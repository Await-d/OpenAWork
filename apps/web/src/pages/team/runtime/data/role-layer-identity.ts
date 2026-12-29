/**
 * role-layer-identity · 团队角色层「展示身份」唯一事实源
 *
 * 背景：team 的对话/状态/图谱里到处都在把 roleLayer（reception/pm1/pm2/
 * executor/reviewer）映射成中文名 + 配色 + 字母代号，散落在 6+ 个文件里各写一份
 * （TeamSessionHeader / TeamSubstateProgressBar / TeamStatusBar / LayeredConversationView
 * / LayerConversationDrawer / build-knowledge-graph 等），措辞与配色互相不一致。
 *
 * 本模块把「一个角色层在 UI 上长什么样」收敛成单一来源：
 *   - label    完整中文名（如「执行层」）
 *   - short    紧凑名（如「执行」）
 *   - code     架构字母代号（b/c/d/e/g，对齐 L1 文档）
 *   - color    主配色（CSS 变量）
 *   - icon     emoji 图标（消息身份头 / 徽章用）
 *   - initials 头像圆点里的缩写（如「执」）
 *
 * 注意：团队运行时有两套 roleLayer 取值——
 *   - 权威 5 层（packages/shared TeamRuntimeLayer）：reception/pm1/pm2/executor/reviewer
 *   - 前端事件层（stores/team TeamRoleLayer）：额外含 user / tester
 * 本表覆盖两套的并集，未知值回退到「团队」中性身份。
 */

import { REFERENCE_AGENT_ROLE_METADATA, type CoreRole } from '@openAwork/shared';

export interface RoleLayerIdentity {
  /** 完整中文名，如「执行层」。 */
  label: string;
  /** 紧凑名，如「执行」。 */
  short: string;
  /** 架构字母代号（b/c/d/e/g）。仅用于调试 / 文档对齐，**不**在用户界面展示。 */
  code: string | null;
  /** 主配色（CSS 变量）。 */
  color: string;
  /** emoji 图标。 */
  icon: string;
  /** 头像圆点缩写（1 个汉字）。 */
  initials: string;
}

const FALLBACK_IDENTITY: RoleLayerIdentity = {
  label: '团队',
  short: '团队',
  code: null,
  color: 'var(--fg-default)',
  icon: '🤖',
  initials: '队',
};

const USER_IDENTITY: RoleLayerIdentity = {
  label: '你',
  short: '你',
  code: null,
  color: 'var(--accent)',
  icon: '🧑',
  initials: '你',
};

const IDENTITY_BY_LAYER: Record<string, RoleLayerIdentity> = {
  user: USER_IDENTITY,
  // 6 个层级各用一枚独立 chart token：chart-1..8 在每个主题内互不重复，
  // 避免语义色（accent / aux / success / contrast）在某些主题里撞成同一色。
  reception: {
    label: '接待层',
    short: '接待',
    code: 'b',
    color: 'var(--chart-1)',
    icon: '🛎️',
    initials: '待',
  },
  pm1: {
    label: '规划层',
    short: '规划',
    code: 'c',
    color: 'var(--chart-2)',
    icon: '🗺️',
    initials: '划',
  },
  pm2: {
    label: '管控层',
    short: '管控',
    code: 'd',
    color: 'var(--chart-3)',
    icon: '🎛️',
    initials: '控',
  },
  executor: {
    label: '执行层',
    short: '执行',
    code: 'e',
    color: 'var(--chart-5)',
    icon: '⚡',
    initials: '行',
  },
  // tester 在前端事件层存在，但权威 5 层把测试并入执行/评审；给一个独立身份兜底。
  tester: {
    label: '测试层',
    short: '测试',
    code: 'f',
    color: 'var(--chart-8)',
    icon: '🧪',
    initials: '测',
  },
  reviewer: {
    label: '评审层',
    short: '评审',
    code: 'g',
    color: 'var(--chart-4)',
    icon: '🔍',
    initials: '评',
  },
};

const ROLE_LAYER_BY_AGENT_ID: Record<string, keyof typeof IDENTITY_BY_LAYER> = {
  user: 'user',
  'interaction-agent': 'reception',
  interaction: 'reception',
  reception: 'reception',
  pm1: 'pm1',
  pm2: 'pm2',
  executor: 'executor',
  tester: 'tester',
  reviewer: 'reviewer',
  librarian: 'reception',
  metis: 'reception',
  oracle: 'reception',
  analyst: 'reception',
  architect: 'reception',
  debugger: 'reception',
  prometheus: 'pm1',
  cassandra: 'pm1',
  planner: 'pm1',
  plan: 'pm1',
  zeus: 'pm2',
  'team-leader': 'pm2',
  leader: 'pm2',
  hephaestus: 'executor',
  atlas: 'reviewer',
  momus: 'reviewer',
  critic: 'reviewer',
};

const CORE_ROLE_TO_LAYER: Partial<Record<CoreRole, keyof typeof IDENTITY_BY_LAYER>> = {
  leader: 'pm2',
  planner: 'pm1',
  researcher: 'reception',
  executor: 'executor',
  reviewer: 'reviewer',
};

const ROLE_LAYER_BY_BUILTIN_AGENT = Object.entries(REFERENCE_AGENT_ROLE_METADATA).reduce<
  Record<string, keyof typeof IDENTITY_BY_LAYER>
>((acc, [agentId, metadata]) => {
  const mappedLayer = CORE_ROLE_TO_LAYER[metadata.canonicalRole.coreRole];
  if (!mappedLayer) {
    return acc;
  }

  acc[agentId] = mappedLayer;
  for (const alias of metadata.aliases ?? []) {
    acc[alias] = mappedLayer;
  }
  return acc;
}, {});

/** 取某个 roleLayer 的展示身份；未知 / null 回退到中性「团队」身份。 */
export function getRoleLayerIdentity(roleLayer: string | null | undefined): RoleLayerIdentity {
  if (!roleLayer) return FALLBACK_IDENTITY;
  return IDENTITY_BY_LAYER[roleLayer] ?? FALLBACK_IDENTITY;
}

/**
 * 把 agentId（层级名 / 内置 agent / 别名）反解为团队层级 key；
 * 找不到时返回 null。供「同一层的历史消息与流式占位消息必须同组」等场景归一化身份。
 */
export function resolveRoleLayerFromAgentId(agentId: string | null | undefined): string | null {
  if (!agentId) return null;
  const normalized = agentId.trim();
  if (!normalized) return null;
  return ROLE_LAYER_BY_AGENT_ID[normalized] ?? ROLE_LAYER_BY_BUILTIN_AGENT[normalized] ?? null;
}

/** 优先按 agentId 反解到团队层级身份；找不到时回退到中性身份。 */
export function getRoleLayerIdentityFromAgentId(
  agentId: string | null | undefined,
): RoleLayerIdentity {
  const layer = resolveRoleLayerFromAgentId(agentId);
  return layer ? (IDENTITY_BY_LAYER[layer] ?? FALLBACK_IDENTITY) : FALLBACK_IDENTITY;
}

/**
 * 紧凑展示名，如「执行」。
 *
 * 不再拼架构字母代号（b/c/d/e/g）：代号只用于架构文档对齐，用户界面上「e · 执行」
 * 这类写法既难懂又和专业中文层名重复；展示一律用中文短名，单一来源仍在本模块。
 */
export function formatRoleLayerTag(roleLayer: string | null | undefined): string {
  return getRoleLayerIdentity(roleLayer).short;
}
