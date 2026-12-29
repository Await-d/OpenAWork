/**
 * 260516-team-phase-d · T-01
 *
 * dispatch_package 标准结构定义。
 *
 * 这是 d 层（PM2）向 e/f/g 层派发任务时的标准载荷格式。
 * 存入 handoff_records.payload_json，由 executor/tester/reviewer 层读取。
 *
 * 结构：
 *   - goal：任务目标（一句话）
 *   - context：上下文摘要（来自 plan + spec 的相关段落）
 *   - toolsets：该任务允许使用的工具类别白名单（D43 门控）
 *   - role：目标角色（executor / tester / reviewer）
 *   - artifactRefs：关联的产物 ID（spec / plan / tasks）
 *   - taskMarkers：从 tasks.md 提取的标记（[P] / [US1] 等）
 *   - ownedPaths：该任务明确负责的文件 / 模块路径，用于自动修正责任边界
 *   - taskProfile：任务画像（kind + surface）
 *   - assignedMember：按 workspace 默认 roster 选中的具体人物槽位
 *   - dependsOn：依赖的 handoff ID 列表（g 依赖 e+f 全部完成）
 *   - optimizedContext：可选的层间消息优化稿；原始 context 始终保留
 *   - messageOptimization：优化状态与可观测元数据
 *   - priority：优先级（high / medium / low）
 */

import { posix } from 'node:path';
import { z } from 'zod';
import { DEFAULT_FIXED_TEAM_MEMBER_SLOTS, TEAM_RUNTIME_LAYER_ORDER } from '@openAwork/shared';
import type { FixedTeamMemberSlot, TeamMemberSpecialty, TeamRuntimeLayer } from '@openAwork/shared';
import { findGlobalSharedWorkspacePaths } from './shared-workspace-files.js';

export const TASK_KINDS = ['build', 'fix', 'refactor', 'review', 'verify', 'docs'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const TASK_SURFACES = [
  'ui',
  'backend',
  'workflow',
  'data',
  'integration',
  'cross-cutting',
] as const;
export type TaskSurface = (typeof TASK_SURFACES)[number];

export const taskProfileSchema = z.object({
  kind: z.enum(TASK_KINDS),
  surface: z.enum(TASK_SURFACES),
});

export type TaskProfile = z.infer<typeof taskProfileSchema>;

export const TOOLSET_CATEGORIES = [
  'read', // 文件读取 / grep / glob
  'write', // 文件写入 / edit / patch
  'shell', // bash 执行
  'web', // websearch / webfetch
  'lsp', // LSP 语义查询
  'test', // 测试执行
  'review', // 代码审查工具
  'desktop', // 系统桌面控制 / 浏览器自动化
  'all', // 不限制（仅 reviewer 使用）
] as const;

export type ToolsetCategory = (typeof TOOLSET_CATEGORIES)[number];

const TEAM_MEMBER_SPECIALTY_VALUES = Array.from(
  new Set<TeamMemberSpecialty>([
    ...DEFAULT_FIXED_TEAM_MEMBER_SLOTS.map((slot) => slot.specialty),
    'custom',
  ]),
) as [TeamMemberSpecialty, ...TeamMemberSpecialty[]];

export const assignedMemberSchema = z.object({
  id: z.string().min(1).max(120),
  layer: z.enum(TEAM_RUNTIME_LAYER_ORDER),
  specialty: z.enum(TEAM_MEMBER_SPECIALTY_VALUES),
  displayName: z.string().min(1).max(200),
  personaKey: z.string().min(1).max(160),
  toolsets: z.array(z.string().min(1).max(80)).max(20),
  required: z.boolean(),
});

export type AssignedMember = z.infer<typeof assignedMemberSchema>;

export const dispatchPackageSchema = z.object({
  goal: z.string().min(1).max(2000),
  context: z.string().max(8000).default(''),
  /** PM2 派发前生成的可读优化稿；缺失时执行层使用原始 context。 */
  optimizedContext: z.string().max(8000).optional(),
  messageOptimization: z
    .object({
      status: z.enum(['optimized', 'fallback', 'disabled']),
      sourceLayer: z.literal('pm2'),
      targetLayer: z.enum(['executor', 'reviewer']),
      originalChars: z.number().int().nonnegative(),
      optimizedChars: z.number().int().nonnegative().optional(),
      requestId: z.string().min(1).optional(),
      reason: z.string().min(1).optional(),
    })
    .optional(),
  toolsets: z.array(z.enum(TOOLSET_CATEGORIES)).min(1).default(['read', 'write', 'shell']),
  role: z.enum(['executor', 'tester', 'reviewer']),
  artifactRefs: z
    .object({
      specId: z.string().optional(),
      planId: z.string().optional(),
      tasksId: z.string().optional(),
    })
    .default({}),
  taskMarkers: z.object({
    taskId: z.string().min(1),
    parallel: z.boolean().default(false),
    story: z.string().optional(),
    priority: z.enum(['high', 'medium', 'low']).default('medium'),
  }),
  ownedPaths: z.array(z.string().min(1).max(400)).max(20).default([]),
  dependencyHandoffIds: z.array(z.string().min(1)).default([]),
  taskProfile: taskProfileSchema,
  assignedMember: assignedMemberSchema.optional(),
  dependsOn: z.array(z.string()).default([]),
});

export type DispatchPackage = z.infer<typeof dispatchPackageSchema>;

export interface ParsedTaskFileEntry {
  kind: 'create' | 'modify' | 'test';
  path: string;
}

export interface ParsedTaskLine {
  taskId: string;
  parallel: boolean;
  /** 任务行勾选状态：`- [x] T001` 视为工作区已声明完成，PM2 重派时可跳过/复用。 */
  completed?: boolean;
  story: string | null;
  explicitProfile: TaskProfile | null;
  title: string;
  priority: 'high' | 'medium' | 'low';
  fileEntries: ParsedTaskFileEntry[];
  deps?: string[];
  /**
   * 任务行是否显式声明过依赖（`[DEPS:T001]`，以及表示「无依赖」的 `[DEPS:无]`）。
   *
   * 旧版任务没有该标记时依赖 `lastNonParallelHandoffId` 兜底串行；显式写
   * `[DEPS:无]` 表示规划层确认该任务无前置依赖，不应再被旧版兜底串行化。
   */
  depsExplicit?: boolean;
  /**
   * 当前任务明确负责的文件 / 模块路径。
   * 优先来自任务块的 `Create/Modify/Test` 清单；标题里的 bracket 路径作兜底。
   */
  ownedPaths: string[];
}

export function normalizeComparablePath(value: string): string {
  return posix.normalize(value.trim().replace(/\\/g, '/'));
}

function isLikelyPath(value: string): boolean {
  return value.includes('/') || value.includes('\\') || /\.[A-Za-z0-9_-]+$/.test(value);
}

/**
 * 从任务标题/错误文本中提取可能的文件或模块路径。
 *
 * 用途：
 * - dispatch_package.ownedPaths：结构化声明任务负责范围
 * - PM2 质量评审回收：判断报错是否落在当前派发 scope 内
 */
export function extractComparablePathsFromText(text: string): string[] {
  const values = new Set<string>();

  const bracketPattern = /\[([^\]\n]+)\]/g;
  for (const match of text.matchAll(bracketPattern)) {
    const raw = (match[1] ?? '').trim();
    for (const candidate of raw.split(',')) {
      const trimmed = candidate.trim();
      if (trimmed.length === 0 || !isLikelyPath(trimmed)) {
        continue;
      }
      values.add(normalizeComparablePath(trimmed));
    }
  }

  // 裸路径匹配故意要求文件扩展名，避免把 executor/reviewer、pm1/pm2 这类
  // 带斜杠的普通短语误判成路径。无扩展名的“模块路径”只接受显式 bracket 形式。
  const barePathPattern =
    /(?:^|[\s(])((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9._-]+)(?!\.[A-Za-z0-9._-])(?=$|[\s),:;])/g;
  for (const match of text.matchAll(barePathPattern)) {
    const candidate = (match[1] ?? '').trim();
    if (candidate.length === 0) {
      continue;
    }
    values.add(normalizeComparablePath(candidate));
  }

  return Array.from(values);
}

function mergeOwnedPaths(...parts: Array<readonly string[] | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    for (const value of part) {
      const normalized = normalizeComparablePath(value);
      if (normalized.length === 0 || seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function extractFileEntriesFromTaskBlock(lines: readonly string[]): ParsedTaskFileEntry[] {
  const entries: ParsedTaskFileEntry[] = [];
  for (const line of lines) {
    const match = /-\s*(Create|Modify|Test):\s*`([^`]+)`/i.exec(line.trim());
    if (!match) {
      continue;
    }
    const kind =
      match[1]?.toLowerCase() === 'create'
        ? 'create'
        : match[1]?.toLowerCase() === 'test'
          ? 'test'
          : 'modify';
    const raw = match[2] ?? '';
    for (const candidate of raw.split(',')) {
      const trimmed = candidate.trim();
      if (trimmed.length === 0 || !isLikelyPath(trimmed)) {
        continue;
      }
      entries.push({
        kind,
        path: normalizeComparablePath(trimmed),
      });
    }
  }
  return entries;
}

function roleToTargetLayer(role: DispatchPackage['role']): TeamRuntimeLayer {
  return role === 'reviewer' ? 'reviewer' : 'executor';
}

function cloneAssignedMember(slot: FixedTeamMemberSlot): AssignedMember {
  return {
    id: slot.id,
    layer: slot.layer,
    specialty: slot.specialty,
    displayName: slot.displayName,
    personaKey: slot.personaKey,
    toolsets: [...slot.toolsets],
    required: slot.required,
  };
}

/**
 * 去掉任务文本里的文件路径（含 `[a/b.ts, ...]` 文件清单）再参与专长关键词匹配。
 *
 * 任务 goal 通常以路径清单开头，其中 `/tests/`、`docs/verification/`、`migrations/`
 * 会让每个任务同时命中 qa / docs / data；不剥离就会盖过显式 `[KIND]` / `[SURFACE]`，
 * 把所有任务吸给同一个成员（历史上全部落到 DevOps / QA）。
 */
function stripFilePathsForSpecialtyText(text: string): string {
  return text
    .replace(/\[[^\]\n]*\]/g, (segment) => {
      return extractComparablePathsFromText(segment).length > 0 ? ' ' : segment;
    })
    .replace(/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9._-]+/g, ' ');
}

function collectTextSpecialtyPreferences(
  parts: Array<string | null | undefined>,
): TeamMemberSpecialty[] {
  const texts = normalizeTaskText(
    parts.map((part) => (typeof part === 'string' ? stripFilePathsForSpecialtyText(part) : part)),
  );
  const preferences: TeamMemberSpecialty[] = [];
  for (const [specialty, patterns] of TEXT_SPECIALTY_KEYWORDS) {
    if (texts.some((part) => patterns.some((pattern) => pattern.test(part.text)))) {
      preferences.push(specialty);
    }
  }
  return preferences;
}

function buildSpecialtyScores(input: {
  context?: string | null;
  goal: string;
  profile: TaskProfile;
  story?: string | null;
}): Map<TeamMemberSpecialty, number> {
  const scores = new Map<TeamMemberSpecialty, number>();
  const addList = (values: readonly TeamMemberSpecialty[], weight: number): void => {
    values.forEach((value, index) => {
      scores.set(value, Math.max(scores.get(value) ?? 0, weight - index));
    });
  };
  // 显式 `[KIND]` / `[SURFACE]` 是第一判据；任务描述里的专长关键词只作为次级修正，
  // 避免「实现后端接口并补测试」这类正常描述把任务抢给 QA。
  // `context` 是整份 spec/plan 共享文本，对所有任务都相同，不参与匹配。
  // review 的预置专项（code-review / quality）只是兜底：任务文本明确指向「安全 / 性能」
  // 这类专项审查时应由专项成员接手，所以它的基准权重低于文本命中分。
  addList(
    KIND_SPECIALTY_PREFERENCES[input.profile.kind],
    input.profile.kind === 'review' ? 10 : 50,
  );
  addList(SURFACE_SPECIALTY_PREFERENCES[input.profile.surface], 40);
  for (const specialty of collectTextSpecialtyPreferences([input.goal, input.story ?? null])) {
    scores.set(specialty, (scores.get(specialty) ?? 0) + 15);
  }
  return scores;
}

function scoreMemberSlot(input: {
  slot: FixedTeamMemberSlot;
  specialtyScores: ReadonlyMap<TeamMemberSpecialty, number>;
  targetLayer: TeamRuntimeLayer;
  /** 已剥离路径并小写化的任务文本（goal / story），用于成员自定义路由关键词匹配。 */
  taskTexts: readonly string[];
}): number {
  let score = input.slot.layer === input.targetLayer ? 100 : 0;
  score += input.specialtyScores.get(input.slot.specialty) ?? 0;
  // 动态识别：成员自填的 routingKeywords 命中任务文本时加分。让自定义角色
  // （specialty='custom' 不在预置关键词表里）也能被「上游」按专长动态匹配到。
  // 用户显式声明的关键词是强信号：每命中一个 +40（封顶 +120），命中 2 个即可
  // 盖过预置 specialty 匹配（最高 +50），从而把"明确擅长此事"的角色排到最前。
  const keywords = input.slot.routingKeywords;
  if (keywords && keywords.length > 0 && input.taskTexts.length > 0) {
    let hits = 0;
    for (const raw of keywords) {
      const kw = raw.trim().toLowerCase();
      // 至少 2 个字符才算有效路由信号：单字符（如 "a" / "的"）几乎匹配任何任务文本，
      // 会让该成员「截胡」所有任务，破坏派发公平性 —— 直接忽略过短关键词。
      if (kw.length < 2) continue;
      if (input.taskTexts.some((text) => text.includes(kw))) hits += 1;
    }
    if (hits > 0) score += Math.min(120, hits * 40);
  }
  return score;
}

export function resolveAssignedMember(input: {
  context?: string | null;
  goal: string;
  profile: TaskProfile;
  role: DispatchPackage['role'];
  roster?: FixedTeamMemberSlot[];
  story?: string | null;
  /**
   * 本轮已分配次数（按 personaKey 计数）。仅用于同等条件下的负载均衡，
   * 不覆盖专长 / 优先级 / required 等更强信号，避免并行任务全部压在同一成员。
   */
  assignedCounts?: ReadonlyMap<string, number>;
}): AssignedMember | undefined {
  const roster = input.roster?.filter((slot) => slot.layer === roleToTargetLayer(input.role)) ?? [];
  if (roster.length === 0) return undefined;

  const specialtyScores = buildSpecialtyScores(input);
  // 自定义成员的 routingKeywords 也只匹配任务目标本身（且剥离路径），避免整份 spec/plan
  // 共享文本或文件路径里的通用词让某个自定义成员截胡所有任务。
  const taskTexts = [input.goal, input.story ?? null]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .map((part) => stripFilePathsForSpecialtyText(part).toLowerCase())
    .filter((part) => part.trim().length > 0);
  const [best] = roster
    .map((slot, index) => {
      const score = scoreMemberSlot({
        slot,
        specialtyScores,
        targetLayer: roleToTargetLayer(input.role),
        taskTexts,
      });
      const load = input.assignedCounts?.get(slot.personaKey) ?? 0;
      return {
        index,
        score,
        // 小额度负载均衡：只压过 1~4 分的相近候选（如 surface 列表顺序差异），
        // 不覆盖专长关键词（≥15）等强信号。封顶避免长期饿死高分成员。
        adjustedScore: score - Math.min(load, 2) * 2,
        slot,
      };
    })
    .sort((left, right) => {
      if (right.adjustedScore !== left.adjustedScore) {
        return right.adjustedScore - left.adjustedScore;
      }
      // 同分时按派发优先级（high > normal > low）排序。
      const pr = (s: FixedTeamMemberSlot): number =>
        s.dispatchPriority === 'high' ? 2 : s.dispatchPriority === 'low' ? 0 : 1;
      if (pr(right.slot) !== pr(left.slot)) return pr(right.slot) - pr(left.slot);
      if (Number(right.slot.required) !== Number(left.slot.required)) {
        return Number(right.slot.required) - Number(left.slot.required);
      }
      const loadOf = (slot: FixedTeamMemberSlot): number =>
        input.assignedCounts?.get(slot.personaKey) ?? 0;
      const loadDiff = loadOf(left.slot) - loadOf(right.slot);
      if (loadDiff !== 0) return loadDiff;
      return left.index - right.index;
    });

  return best ? cloneAssignedMember(best.slot) : undefined;
}

const KIND_HINTS: Readonly<Record<TaskKind, string>> = {
  build: '这是实现任务。优先给出最小可交付实现，避免过度抽象。',
  fix: '这是 bug 修复任务。先复现问题，再定位根因，最后做最小修复并补回归测试。',
  refactor: '这是重构任务。默认保持行为不变，优先清晰边界和最小改动。',
  review: '这是代码评审任务。重点输出问题清单、证据、严重度和建议。',
  verify: '这是验证/测试任务。优先补测试、复现失败路径并验证修复。',
  docs: '这是纯文档任务。面向读者组织结构，保持术语统一、示例清晰。不要运行测试、构建或启动服务；只做文档编辑与只读核对，用 read/grep/glob/git diff 检查内容与结构，验收证据引用本轮成功且未截断的 read（toolCallId + path）。',
};

const SURFACE_HINTS: Readonly<Record<TaskSurface, string>> = {
  ui: '前端关注：交互状态、响应式、可访问性、设计 token。',
  backend: '后端关注：接口契约、校验、错误处理、鉴权、幂等。',
  workflow: '工作流关注：状态机、handoff、依赖、取消/重试、流转正确性。',
  data: '数据关注：schema、迁移、索引、持久化、回滚。',
  integration: '集成关注：外部 API、MCP/LSP/Channel/Sidecar 交互、超时和重试。',
  'cross-cutting': '跨切面任务：优先识别依赖顺序与副作用，避免一次改太多面。',
};

const KIND_SPECIALTY_PREFERENCES: Readonly<Record<TaskKind, readonly TeamMemberSpecialty[]>> = {
  build: [],
  fix: [],
  refactor: [],
  review: ['code-review', 'quality'],
  verify: ['qa', 'quality'],
  docs: ['docs'],
};

const SURFACE_SPECIALTY_PREFERENCES: Readonly<Record<TaskSurface, readonly TeamMemberSpecialty[]>> =
  {
    ui: ['frontend'],
    backend: ['backend'],
    workflow: ['workflow'],
    data: ['data'],
    integration: ['integration'],
    'cross-cutting': ['platform', 'devops'],
  };

const TEXT_SPECIALTY_KEYWORDS: ReadonlyArray<[TeamMemberSpecialty, RegExp[]]> = [
  ['security', [/安全/, /鉴权/, /权限/, /auth/i, /security/i]],
  ['observability', [/可观测/, /日志/, /指标/, /trace/i, /metric/i, /logging/i]],
  ['sre', [/运维/, /稳定性/, /告警/, /sre/i, /incident/i]],
  ['devops', [/部署/, /发布/, /流水线/, /ci\b/i, /cd\b/i, /deploy/i, /release/i, /devops/i]],
  ['platform', [/平台/, /基础设施/, /infra/i, /platform/i]],
  ['qa', [/测试/, /验证/, /回归/, /e2e/i, /test/i]],
  ['docs', [/文档/, /说明/, /指南/, /readme/i, /docs?/i]],
  ['frontend', [/前端/, /页面/, /界面/, /组件/, /样式/, /ui\b/i, /react/i]],
  ['backend', [/后端/, /接口/, /路由/, /服务端/, /gateway/i, /api\b/i, /server/i]],
  ['data', [/数据库/, /持久化/, /迁移/, /schema/i, /sqlite/i, /postgres/i, /redis/i]],
  ['workflow', [/工作流/, /派发/, /编排/, /状态机/, /handoff/i, /workflow/i]],
  ['integration', [/集成/, /webhook/i, /mcp/i, /lsp/i, /channel/i, /sidecar/i]],
];

const TASK_KIND_KEYWORDS: ReadonlyArray<[TaskKind, RegExp[]]> = [
  ['review', [/\breview\b/i, /评审/, /审查/, /审阅/, /质量检查/, /\bcode review\b/i]],
  [
    'verify',
    [
      /\bverify\b/i,
      /\btest(s|ing)?\b/i,
      /测试/,
      /验证/,
      /验收/,
      /回归/,
      /单测/,
      /单元测试/,
      /集成测试/,
      /\be2e\b/i,
    ],
  ],
  ['docs', [/\bdocs?\b/i, /文档/, /说明/, /手册/, /指南/, /\breadme\b/i]],
  [
    'fix',
    [/\bfix\b/i, /\bbug\b/i, /修复/, /修正/, /报错/, /异常/, /故障/, /错误/, /崩溃/, /\bissue\b/i],
  ],
  ['refactor', [/\brefactor\b/i, /重构/, /拆分/, /梳理/, /整理/, /\bcleanup\b/i]],
  [
    'build',
    [
      /\bimplement(ed|ing)?\b/i,
      /\bbuild\b/i,
      /实现/,
      /新增/,
      /添加/,
      /开发/,
      /接入/,
      /落地/,
      /功能/,
      /\bfeature\b/i,
    ],
  ],
];

const TASK_SURFACE_KEYWORDS: ReadonlyArray<[TaskSurface, RegExp[]]> = [
  [
    'ui',
    [
      /\bui\b/i,
      /前端/,
      /页面/,
      /界面/,
      /组件/,
      /样式/,
      /布局/,
      /交互/,
      /\ba11y\b/i,
      /响应式/,
      /视觉/,
    ],
  ],
  [
    'workflow',
    [
      /\bworkflow\b/i,
      /工作流/,
      /\bhandoff\b/i,
      /派发/,
      /编排/,
      /状态机/,
      /\bsubstate\b/i,
      /\bclaim\b/i,
      /\bscheduler\b/i,
      /\borchestrator\b/i,
      /\bpm1\b/i,
      /\bpm2\b/i,
    ],
  ],
  [
    'data',
    [
      /\bdata\b/i,
      /数据库/,
      /\bdb\b/i,
      /\bschema\b/i,
      /\bmigration\b/i,
      /索引/,
      /表结构/,
      /持久化/,
      /存储/,
      /\bsqlite\b/i,
      /\bpostgres\b/i,
      /\bredis\b/i,
    ],
  ],
  [
    'integration',
    [
      /\bintegration\b/i,
      /集成/,
      /\bmcp\b/i,
      /\blsp\b/i,
      /\bchannel\b/i,
      /\bwebhook\b/i,
      /\bsidecar\b/i,
      /\bprovider\b/i,
      /\badapter\b/i,
      /\bbridge\b/i,
      /\boauth\b/i,
      /\bplugin\b/i,
    ],
  ],
  [
    'backend',
    [
      /\bbackend\b/i,
      /后端/,
      /\bapi\b/i,
      /接口/,
      /路由/,
      /\bservice\b/i,
      /\bhandler\b/i,
      /\bcontroller\b/i,
      /\bgateway\b/i,
      /\bserver\b/i,
      /\bauth\b/i,
      /鉴权/,
      /\bsession\b/i,
      /\bstream\b/i,
      /\bws\b/i,
      /\bhttp\b/i,
    ],
  ],
];

type WeightedText = { text: string; weight: number };

function normalizeTaskText(parts: Array<string | null | undefined>): WeightedText[] {
  return parts
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .map((text, index) => ({
      text: text.toLowerCase(),
      weight: index === 0 ? 3 : index === 1 ? 2 : 1,
    }));
}

function pickCategory<T extends string>(
  texts: WeightedText[],
  entries: ReadonlyArray<[T, RegExp[]]>,
  fallback: T,
): T {
  let bestValue = fallback;
  let bestScore = 0;

  for (const [value, patterns] of entries) {
    let score = 0;
    for (const part of texts) {
      if (patterns.some((pattern) => pattern.test(part.text))) {
        score += part.weight;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestValue = value;
    }
  }

  return bestValue;
}

export function inferTaskKind(input: {
  title: string;
  context?: string | null;
  story?: string | null;
}): TaskKind {
  const texts = normalizeTaskText([input.title, input.story ?? null, input.context ?? null]);
  return pickCategory(texts, TASK_KIND_KEYWORDS, 'build');
}

export function inferTaskSurface(input: {
  title: string;
  context?: string | null;
  story?: string | null;
}): TaskSurface {
  const texts = normalizeTaskText([input.title, input.story ?? null, input.context ?? null]);
  return pickCategory(texts, TASK_SURFACE_KEYWORDS, 'cross-cutting');
}

export function inferTaskProfile(input: {
  title: string;
  context?: string | null;
  story?: string | null;
}): TaskProfile {
  return {
    kind: inferTaskKind(input),
    surface: inferTaskSurface(input),
  };
}

export function buildTaskProfilePromptFragment(profile: TaskProfile): string {
  return [
    `【任务画像】类型：${profile.kind}；领域：${profile.surface}`,
    `- ${KIND_HINTS[profile.kind]}`,
    `- ${SURFACE_HINTS[profile.surface]}`,
  ].join('\n');
}

/**
 * 从 tasks.md 的一行任务文本中提取标记。
 *
 * 格式：`- [ ] T001 [P] [US1] 描述文本`
 */
export function parseTaskLine(line: string): ParsedTaskLine | null {
  const trimmed = line.trim();
  // 匹配 `- [ ] T001` 或 `- [x] T001`
  const taskMatch = /^-\s*\[([ xX])\]\s*(T\d+)\s*(.*)$/i.exec(trimmed);
  if (!taskMatch) return null;

  const completed = (taskMatch[1] ?? '').trim().toLowerCase() === 'x';
  const taskId = (taskMatch[2] ?? '').toUpperCase();
  const rest = taskMatch[3] ?? '';

  const parallel = /\[P\]/i.test(rest);
  const storyMatch = /\[(US\d+)\]/i.exec(rest);
  const story = storyMatch?.[1] ?? null;
  const kindMatch = /\[KIND:([A-Z-]+)\]/i.exec(rest);
  const surfaceMatch = /\[SURFACE:([A-Z-]+)\]/i.exec(rest);
  const explicitProfile = parseExplicitTaskProfile(kindMatch?.[1], surfaceMatch?.[1]);
  const dependencyMarkers = [...rest.matchAll(/\[DEPS:([^\]]*)\]/gi)];
  const emptyDepsPlaceholders = new Set(['无', '无依赖', 'NONE', 'N/A', 'NA', 'NIL', '-', '—']);
  const rawDeps = dependencyMarkers.flatMap((match) =>
    (match[1] ?? '').split(',').map((value) => value.trim().toUpperCase()),
  );
  // `[DEPS:无]` / `[DEPS:N/A]` 是模型表达「无前置依赖」的自然写法；等价于不写依赖。
  // 但 `[DEPS:]`（空串）仍保留给校验器拒绝，避免静默吞掉无效依赖标记。
  const deps = rawDeps.filter((value) => !emptyDepsPlaceholders.has(value));

  // 移除标记后剩余的就是标题
  const title = rest
    .replace(/\[P\]/gi, '')
    .replace(/\[US\d+\]/gi, '')
    .replace(/\[KIND:[^\]]+\]/gi, '')
    .replace(/\[SURFACE:[^\]]+\]/gi, '')
    .replace(/\[DEPS:[^\]]*\]/gi, '')
    .trim();

  // 优先级推导：高优先级任务通常在 Phase 1/2，或标记为 high
  let priority: 'high' | 'medium' | 'low' = 'medium';
  if (/high|critical|阻塞|blocking/i.test(rest)) priority = 'high';
  if (/low|optional|nice.to.have/i.test(rest)) priority = 'low';

  return {
    taskId,
    parallel,
    completed,
    story,
    explicitProfile,
    title,
    priority,
    ...(dependencyMarkers.length > 0 ? { depsExplicit: true } : {}),
    ...(dependencyMarkers.length > 0 && deps.length > 0 ? { deps: [...new Set(deps)] } : {}),
    fileEntries: [],
    ownedPaths: extractComparablePathsFromText(title),
  };
}

function parseExplicitTaskProfile(
  rawKind: string | undefined,
  rawSurface: string | undefined,
): TaskProfile | null {
  if (!rawKind || !rawSurface) {
    return null;
  }
  const result = taskProfileSchema.safeParse({
    kind: rawKind.toLowerCase(),
    surface: rawSurface.toLowerCase(),
  });
  return result.success ? result.data : null;
}

/**
 * 解析任务块里的 `**依赖**：...` 字段。
 *
 * 新模板要求每个任务块声明依赖（无依赖写 `**依赖**：无`），但模型偶尔会漏写
 * 行内 `[DEPS:...]` 标记——仅凭行内标记缺失就走旧版串行兜底，会把本可并行的
 * 新格式任务整条串行化。这里把块级依赖字段当作显式声明（不含括号里的并行说明：
 * `**依赖**：T001（与 T002 可并行）` 只识别 T001）。
 */
function extractBlockDependencyInfo(lines: readonly string[]): {
  hasDependencyField: boolean;
  deps: string[];
} {
  let hasDependencyField = false;
  const deps = new Set<string>();
  for (const line of lines) {
    const match = /^\s*\*\*\s*依赖(?:关系)?\s*\*\*\s*[:：]\s*(.*)$/.exec(line);
    if (!match) continue;
    hasDependencyField = true;
    const head = (match[1] ?? '').split(/[（(]/)[0] ?? '';
    for (const idMatch of head.matchAll(/\bT\d+\b/gi)) {
      deps.add(idMatch[0].toUpperCase());
    }
  }
  return { hasDependencyField, deps: [...deps] };
}

/**
 * 从完整 tasks.md 内容中提取所有任务行。
 */
export function parseAllTasks(tasksContent: string): ParsedTaskLine[] {
  const lines = tasksContent.split('\n');
  const tasks: ParsedTaskLine[] = [];
  let currentTask: ParsedTaskLine | null = null;
  let currentBlockLines: string[] = [];

  const flushCurrentTask = (): void => {
    if (!currentTask) {
      return;
    }
    const blockFileEntries = extractFileEntriesFromTaskBlock(currentBlockLines);
    const blockOwnedPaths = mergeOwnedPaths(blockFileEntries.map((entry) => entry.path));
    const blockDependencies = extractBlockDependencyInfo(currentBlockLines);
    const hasInlineDependencyMarker = currentTask.depsExplicit === true;
    const depsExplicit = hasInlineDependencyMarker || blockDependencies.hasDependencyField;
    const deps = hasInlineDependencyMarker
      ? currentTask.deps
      : blockDependencies.deps.length > 0
        ? blockDependencies.deps
        : undefined;
    tasks.push({
      ...currentTask,
      ...(depsExplicit ? { depsExplicit: true } : {}),
      ...(deps ? { deps } : {}),
      fileEntries: blockFileEntries,
      ownedPaths: mergeOwnedPaths(currentTask.ownedPaths, blockOwnedPaths),
    });
    currentTask = null;
    currentBlockLines = [];
  };

  for (const line of lines) {
    const parsed = parseTaskLine(line);
    if (parsed) {
      flushCurrentTask();
      currentTask = parsed;
      continue;
    }
    if (currentTask) {
      currentBlockLines.push(line);
    }
  }
  flushCurrentTask();
  return tasks;
}

function isStructuredTaskTitle(title: string): boolean {
  return /^\[[^\]\n]+\]\s+.+\s+-\s+.+$/.test(title.trim());
}

export function validateParsedTasks(tasks: ParsedTaskLine[]): string[] {
  const issues: string[] = [];
  const precedingIds = new Set<string>();
  for (const task of tasks) {
    if (precedingIds.has(task.taskId)) {
      issues.push(`${task.taskId} 任务编号重复`);
    }
    for (const dependency of task.deps ?? []) {
      if (!/^T\d+$/.test(dependency) || !precedingIds.has(dependency)) {
        issues.push(`${task.taskId} 依赖无效，必须引用前序任务：${dependency || '（空）'}`);
      }
    }
    precedingIds.add(task.taskId);
  }
  if (tasks.length === 0) {
    issues.push('tasks.md 中未找到任何任务');
    return issues;
  }
  // 检测步骤性任务标题——这些词开头通常意味着把一个交付物拆成了多个子步骤。
  // 「验证 / 对比」本身可以是独立可交付的 verify 任务（例如性能对比、回归验证），
  // 不在此列；显式 KIND:verify / review 任务也不受该启发式限制。
  const stepVerbPattern = /^(确认|调研|检查|分析|评估|梳理|整理|规划|设计.*规范|定义.*格式)/;
  for (const task of tasks) {
    if (!isStructuredTaskTitle(task.title)) {
      issues.push(
        `${task.taskId} 任务标题不符合"[文件/模块路径] 动作 - 预期结果"格式：${task.title || '（空）'}`,
      );
    }
    if (/^(未命名任务|待补充|todo|tbd|无标题|暂无)$/i.test(task.title.trim())) {
      issues.push(`${task.taskId} 任务标题过于模糊：${task.title}`);
    }
    // 检测步骤性任务（如"确认文档格式""调研方案"）
    // 这些通常是拆分过细的信号——应合并到主任务
    const titleAfterPath = task.title.replace(/^\[[^\]]+\]\s*/, '');
    const isVerificationTask =
      task.explicitProfile?.kind === 'verify' || task.explicitProfile?.kind === 'review';
    if (!isVerificationTask && stepVerbPattern.test(titleAfterPath)) {
      issues.push(
        `${task.taskId} 任务疑似拆分过细的子步骤（"${titleAfterPath}"）——应与主任务合并为一个完整可交付任务`,
      );
    }
  }
  return issues;
}

export type DispatchTaskRole = 'executor' | 'reviewer';

export interface TaskDependencyGraphNode {
  taskId: string;
  parallel: boolean;
  deps?: readonly string[];
  depsExplicit?: boolean;
  ownedPaths: readonly string[];
  role: DispatchTaskRole;
}

export interface TaskDependencyGraphEdge {
  taskId: string;
  dependsOn: string[];
}

export function resolveDispatchTaskProfile(
  task: ParsedTaskLine,
  context?: string | null,
): TaskProfile {
  return (
    task.explicitProfile ??
    inferTaskProfile({
      title: task.title,
      context: context ?? '',
      story: task.story,
    })
  );
}

/**
 * `KIND:review` 只有在纯只读审查时才派给 reviewer；如果任务声明了 Create/Modify
 * 文件（典型是「盘点/形成基线文档」这类审计任务），reviewer 没有写工具，必须按
 * executor 派发，否则 reviewer 会回报「无法评审（产物缺失）」并卡死下游依赖。
 */
export function resolveDispatchTaskRole(
  task: ParsedTaskLine,
  taskProfile: TaskProfile,
): DispatchTaskRole {
  const taskWritesFiles = task.fileEntries.some(
    (entry) => entry.kind === 'create' || entry.kind === 'modify',
  );
  return taskProfile.kind === 'review' && !taskWritesFiles ? 'reviewer' : 'executor';
}

function pathsOverlapForDispatch(left: string, right: string): boolean {
  const current = normalizeComparablePath(left).replace(/\/$/, '');
  const previous = normalizeComparablePath(right).replace(/\/$/, '');
  return (
    current === previous || current.startsWith(`${previous}/`) || previous.startsWith(`${current}/`)
  );
}

/**
 * 计算 tasks 依赖图的声明边（与 `buildDispatchPackages` 实际派发规则同口径）。
 *
 * 规则：
 *   - 显式 `[DEPS:...]` 原样保留；
 *   - 缺少依赖标记且未标 `[P]` 的旧格式任务，依赖前一个非 `[P]` 任务（串行兜底）；
 *   - 文件责任范围（含目录前缀）重叠的任务串行；
 *   - reviewer 等待此前全部 executor（至少依赖关系上如此），避免只读评审与写入并行。
 *
 * 独立函数供 dispatch 与 planning contract 校验共用，避免校验看到的依赖图与真实
 * 派发图不一致（例如校验以为可并行、实际因路径重叠被串行）。
 */
export function computeTaskDependencies(
  nodes: readonly TaskDependencyGraphNode[],
): TaskDependencyGraphEdge[] {
  const edges: TaskDependencyGraphEdge[] = [];
  const processed: TaskDependencyGraphNode[] = [];
  let lastNonParallelTaskId: string | null = null;

  for (const node of nodes) {
    const dependsOn = new Set(node.deps ?? []);
    if (node.deps === undefined && !node.parallel && !node.depsExplicit && lastNonParallelTaskId) {
      dependsOn.add(lastNonParallelTaskId);
    }
    for (const prev of processed) {
      const overlaps = node.ownedPaths.some((path) =>
        prev.ownedPaths.some((previousPath) => pathsOverlapForDispatch(path, previousPath)),
      );
      if ((node.role === 'reviewer' && prev.role === 'executor') || overlaps) {
        dependsOn.add(prev.taskId);
      }
    }
    edges.push({ taskId: node.taskId, dependsOn: [...dependsOn] });
    processed.push(node);
    if (!node.parallel) {
      lastNonParallelTaskId = node.taskId;
    }
  }

  return edges;
}

/**
 * 根据解析出的任务列表，构建 dispatch_packages。
 *
 * 规则：
 *   - 标记 [P] 的任务 → role=executor，可并行
 *   - 未标记 [P] 且无显式依赖的旧格式任务 → 串行兜底（依赖前一个非 [P] 任务）
 *   - 显式 `[DEPS:T001,T002]` 优先；`[DEPS:无]` 不串行化
 *   - 纯只读 review 任务 → role=reviewer
 */
export function buildDispatchPackages(input: {
  tasks: ParsedTaskLine[];
  artifactRefs: DispatchPackage['artifactRefs'];
  context: string;
  assignedMemberRoster?: FixedTeamMemberSlot[];
  executorToolsets?: ToolsetCategory[];
  reviewerToolsets?: ToolsetCategory[];
  /**
   * Hard cap on how many dispatch packages (= child handoffs) are produced.
   * tasks.md is generated by an upstream LLM (PM1), so a runaway / hostile
   * plan with hundreds of `- [ ] T00N` lines would otherwise fan out into
   * unbounded child handoffs -> child sessions, exhausting PIDs / FDs / DB
   * rows / LLM budget. When the parsed task count exceeds the cap, only the
   * first `maxPackages` tasks (in document order, preserving the dependency
   * prefix) are dispatched. `<= 0` / undefined disables the cap.
   */
  maxPackages?: number;
}): DispatchPackage[] {
  const validationIssues = validateParsedTasks(input.tasks);
  if (validationIssues.length > 0) {
    // 不抛异常——返回空数组让 PM2 的空派发降级逻辑接管（退回 PM1 或创建综合任务）
    console.warn(`[dispatch-package] tasks.md 校验问题：${validationIssues.join('；')}`);
    return [];
  }
  const packages: DispatchPackage[] = [];
  const assignmentCounts = new Map<string, number>();

  const cappedTasks =
    typeof input.maxPackages === 'number' && input.maxPackages > 0
      ? input.tasks.slice(0, input.maxPackages)
      : input.tasks;

  const preparedTasks = cappedTasks.map((task) => {
    const taskProfile = resolveDispatchTaskProfile(task, input.context);
    const role = resolveDispatchTaskRole(task, taskProfile);
    const ownedPaths =
      task.ownedPaths.length > 0 ? task.ownedPaths : extractComparablePathsFromText(task.title);
    return { task, taskProfile, role, ownedPaths };
  });
  const dependencyEdges = computeTaskDependencies(
    preparedTasks.map(({ task, role, ownedPaths }) => ({
      taskId: task.taskId,
      parallel: task.parallel,
      ...(task.deps !== undefined ? { deps: task.deps } : {}),
      ...(task.depsExplicit ? { depsExplicit: true } : {}),
      ownedPaths,
      role,
    })),
  );

  for (let index = 0; index < preparedTasks.length; index += 1) {
    const { task, taskProfile, role, ownedPaths } = preparedTasks[index]!;
    const toolsets: ToolsetCategory[] =
      role === 'reviewer'
        ? (input.reviewerToolsets ?? ['read', 'lsp', 'review'])
        : (input.executorToolsets ?? ['read', 'write', 'shell', 'lsp', 'test', 'desktop']);
    const dependsOn = dependencyEdges[index]?.dependsOn ?? [];

    const assignedMember = resolveAssignedMember({
      context: input.context,
      goal: task.title,
      profile: taskProfile,
      role,
      roster: input.assignedMemberRoster,
      story: task.story,
      assignedCounts: assignmentCounts,
    });
    if (assignedMember) {
      assignmentCounts.set(
        assignedMember.personaKey,
        (assignmentCounts.get(assignedMember.personaKey) ?? 0) + 1,
      );
    }

    const pkg: DispatchPackage = {
      goal: task.title,
      context: input.context,
      toolsets,
      role,
      artifactRefs: input.artifactRefs,
      ownedPaths,
      taskProfile,
      taskMarkers: {
        taskId: task.taskId,
        parallel: task.parallel,
        story: task.story ?? undefined,
        priority: task.priority,
      },
      ...(assignedMember ? { assignedMember } : {}),
      dependencyHandoffIds: [],
      dependsOn: [...dependsOn],
    };
    packages.push(pkg);
  }

  appendParallelPeerContext(packages);
  return packages;
}

const MAX_DISPATCH_CONTEXT_CHARS = 8000;
const MAX_PEER_CONTEXT_ENTRIES = 8;

/**
 * 给多个并行 executor 注入「同伴任务与文件边界」提示。
 *
 * 多代理并行时，每个成员只知道自己的任务，容易顺手改动共享配置 / 公共入口，
 * 触发写冲突守卫导致返工。这里把同批其它执行任务的负责人、范围与依赖关系
 * 压成一段短协作约定，让代理在动手前就知道哪些文件属于别人。
 */
function appendParallelPeerContext(packages: DispatchPackage[]): void {
  const executorPackages = packages.filter((pkg) => pkg.role === 'executor');
  if (executorPackages.length < 2) return;
  for (const current of executorPackages) {
    const currentTaskId = current.taskMarkers.taskId;
    const peers = executorPackages.filter((pkg) => pkg.taskMarkers.taskId !== currentTaskId);
    if (peers.length === 0) continue;
    const remaining = MAX_DISPATCH_CONTEXT_CHARS - current.context.length;
    if (remaining < 120) continue;
    const lines = peers.slice(0, MAX_PEER_CONTEXT_ENTRIES).map((peer) => {
      const owner = peer.assignedMember?.displayName?.trim() || '待分配成员';
      const title = peer.goal.replace(/\s+/g, ' ').trim().slice(0, 90);
      const relation = peer.dependsOn.includes(currentTaskId)
        ? '依赖你的产出'
        : current.dependsOn.includes(peer.taskMarkers.taskId)
          ? '你需要等待它完成'
          : '可并行';
      const sharedPaths = findGlobalSharedWorkspacePaths(peer.ownedPaths);
      const scope =
        peer.ownedPaths.length > 0
          ? `；负责：${peer.ownedPaths.slice(0, 4).join('、')}${
              peer.ownedPaths.length > 4 ? ` 等 ${peer.ownedPaths.length} 项` : ''
            }${
              sharedPaths.length > 0 ? `（含共享文件：${sharedPaths.slice(0, 3).join('、')}）` : ''
            }`
          : '';
      return `- ${peer.taskMarkers.taskId}（${owner}）：${title}（${relation}${scope}）`;
    });
    if (peers.length > MAX_PEER_CONTEXT_ENTRIES) {
      lines.push(`- 另有 ${peers.length - MAX_PEER_CONTEXT_ENTRIES} 个执行任务`);
    }
    const ownShared = findGlobalSharedWorkspacePaths(current.ownedPaths);
    const ownSharedLine =
      ownShared.length > 0
        ? `你负责的共享文件：${ownShared.slice(0, 4).join('、')}（请确保与其它任务的接线完整；其它并行任务不会修改这些文件）`
        : null;
    const peerBlock = [
      '',
      '',
      `【并行协作约定】本轮共有 ${executorPackages.length} 个执行任务，请只修改自己负责的范围，避免覆盖同伴改动：`,
      ...(ownSharedLine ? [ownSharedLine] : []),
      ...lines,
      '约束：写文件前先读取当前内容；若工具提示文件已被其他会话修改（file_changed_since_read），请重新读取后再修改，不要强行覆盖；只修改自己负责的文件。全局共享文件（package.json / lockfile / tsconfig / 路由与模块注册表 / 包级 index 入口等）由负责它的任务或最终集成收口任务统一修改，不得越界写入；模块局部 index.ts / mod.rs 由所属模块任务独占；确需修改职责外文件时，请在 submit_execution_result 的 summary/blockedReason 中说明原因并请求协调。',
    ].join('\n');
    const appended = peerBlock.slice(0, remaining);
    current.context = `${current.context}${appended}`;
  }
}

/**
 * 自动补一个独立的只读评审任务（reviewer 层）。
 *
 * 规划层不一定产出纯只读 `KIND:review` 任务（verify / docs 任务需要写文件，只能由
 * executor 承担），导致 reviewer 层虽然编制齐全却从未收到 handoff。这里在 PM2 派发
 * 阶段兜底：只要本轮存在执行任务且没有 reviewer 任务，就追加一条依赖全部执行任务的
 * 只读评审包，让 reviewer 层在所有 executor 完成后实际参与独立评审，随后再由 PM2
 * 进行最终质量评审。
 */
export const INDEPENDENT_REVIEW_TASK_ID = 'T-REVIEW';

export interface IndependentReviewTaskSummary {
  taskId: string;
  goal: string;
}

/** 直接根据已完成/待评审任务摘要构造独立评审包（供 PM2 runner 与质量评审兜底共用）。 */
export function createIndependentReviewPackage(input: {
  tasks: readonly IndependentReviewTaskSummary[];
  artifactRefs: DispatchPackage['artifactRefs'];
  context: string;
  assignedMemberRoster?: FixedTeamMemberSlot[];
  reviewerToolsets?: ToolsetCategory[];
}): DispatchPackage {
  const profile: TaskProfile = { kind: 'review', surface: 'cross-cutting' };
  const goal = '独立评审全部任务交付物 - 依据验收标准检查实现、测试与风险并输出评审结论';
  const reviewerRoster = input.assignedMemberRoster?.filter((slot) => slot.layer === 'reviewer');
  const preferredQuality =
    reviewerRoster?.find((slot) => slot.specialty === 'quality') ??
    reviewerRoster?.find((slot) => slot.id === 'reviewer-quality');
  const assignedMember = preferredQuality
    ? cloneAssignedMember(preferredQuality)
    : resolveAssignedMember({
        context: input.context,
        goal,
        profile,
        role: 'reviewer',
        roster: input.assignedMemberRoster,
        story: null,
      });

  const taskList = input.tasks
    .map((task) => `- ${task.taskId}: ${task.goal.slice(0, 160)}`)
    .join('\n');
  const reviewContext = [
    input.context,
    '',
    `**评审任务 ID**：${INDEPENDENT_REVIEW_TASK_ID}（submit_review 的 taskId 字段必须原样填写此值）`,
    '',
    '【待独立评审的交付任务】',
    taskList,
    '',
    '请只读检查上述任务的实际交付物与验证证据，输出问题清单、风险和改进建议；不要修改文件。',
  ]
    .join('\n')
    .slice(0, 8000);

  return {
    goal,
    context: reviewContext,
    toolsets: input.reviewerToolsets ?? ['read', 'lsp', 'review'],
    role: 'reviewer',
    artifactRefs: input.artifactRefs,
    ownedPaths: [],
    taskProfile: profile,
    taskMarkers: {
      taskId: INDEPENDENT_REVIEW_TASK_ID,
      parallel: false,
      priority: 'high',
    },
    ...(assignedMember ? { assignedMember } : {}),
    dependencyHandoffIds: [],
    dependsOn: Array.from(new Set(input.tasks.map((task) => task.taskId))),
  };
}

export function buildIndependentReviewPackage(input: {
  packages: readonly DispatchPackage[];
  artifactRefs: DispatchPackage['artifactRefs'];
  context: string;
  assignedMemberRoster?: FixedTeamMemberSlot[];
  reviewerToolsets?: ToolsetCategory[];
}): DispatchPackage | null {
  if (input.packages.length === 0) return null;
  if (input.packages.some((pkg) => pkg.role === 'reviewer')) return null;
  return createIndependentReviewPackage({
    tasks: input.packages.map((pkg) => ({
      taskId: pkg.taskMarkers.taskId,
      goal: pkg.goal,
    })),
    artifactRefs: input.artifactRefs,
    context: input.context,
    ...(input.assignedMemberRoster ? { assignedMemberRoster: input.assignedMemberRoster } : {}),
    ...(input.reviewerToolsets ? { reviewerToolsets: input.reviewerToolsets } : {}),
  });
}
