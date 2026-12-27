/**
 * 团队编制（根会话 metadata.teamDefinition.memberSlots）解析。
 *
 * 独立为 data 纯函数模块，供画布与 3D 办公室等视图共享，避免跨 tab 依赖。
 */

export interface TeamRosterSlot {
  id: string;
  layer: string;
  displayName?: string | null;
  specialty?: string | null;
  personaKey?: string | null;
}

export interface TeamRosterSessionLike {
  id: string;
  parentSessionId: string | null;
  roleLayer?: string | null;
  metadataJson?: string | null;
}

/** 角色专长 → 展示文案（与团队治理页的专长标签保持一致）。 */
const SPECIALTY_LABELS: Record<string, string> = {
  intake: '需求澄清',
  'product-planning': '产品规划',
  'task-planning': '任务拆解',
  'tech-lead': '技术负责人',
  dispatch: '调度派发',
  release: '发布管理',
  frontend: '前端',
  backend: '后端',
  data: '数据',
  workflow: '工作流',
  integration: '集成',
  qa: '测试验证',
  docs: '文档',
  devops: 'DevOps / 部署',
  platform: '平台工程',
  'code-review': '代码评审',
  security: '安全',
  sre: 'SRE / 运维',
  observability: '可观测性',
  quality: '质量',
  custom: '自定义角色',
};

export function resolveSpecialtyLabel(specialty: string | null | undefined): string {
  const key = specialty?.trim();
  if (!key) return '';
  return SPECIALTY_LABELS[key] ?? '';
}

function parseRosterSlotsFromMetadata(metadataJson: string | null | undefined): TeamRosterSlot[] {
  if (!metadataJson) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadataJson);
  } catch (_err) {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const teamDefinition = (parsed as Record<string, unknown>)['teamDefinition'];
  if (!teamDefinition || typeof teamDefinition !== 'object' || Array.isArray(teamDefinition)) {
    return [];
  }
  const rawSlots = (teamDefinition as Record<string, unknown>)['memberSlots'];
  if (!Array.isArray(rawSlots)) return [];
  const slots: TeamRosterSlot[] = [];
  for (const entry of rawSlots) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const layer = typeof rec['layer'] === 'string' ? rec['layer'].trim() : '';
    if (!layer) continue;
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
    const personaKey =
      typeof rec['personaKey'] === 'string' && rec['personaKey'].trim()
        ? rec['personaKey'].trim()
        : null;
    if (!id && !personaKey) continue;
    slots.push({
      id: id || personaKey!,
      layer,
      displayName: typeof rec['displayName'] === 'string' ? rec['displayName'] : null,
      specialty: typeof rec['specialty'] === 'string' ? rec['specialty'] : null,
      personaKey,
    });
  }
  return slots;
}

/**
 * 从会话快照中解析团队编制（AI 创建的角色名单）：
 * 优先 `receptionSessionId` 指定的根会话，其次 roleLayer=reception 的根会话，最后兜底遍历全部会话。
 */
export function parseTeamRosterSlots(
  sessions: readonly TeamRosterSessionLike[],
  receptionSessionId?: string | null,
): TeamRosterSlot[] {
  if (sessions.length === 0) return [];
  const ordered: TeamRosterSessionLike[] = [];
  const seen = new Set<string>();
  const push = (session: TeamRosterSessionLike | undefined): void => {
    if (!session || seen.has(session.id)) return;
    seen.add(session.id);
    ordered.push(session);
  };
  if (receptionSessionId) push(sessions.find((session) => session.id === receptionSessionId));
  for (const session of sessions) {
    if (session.parentSessionId == null && session.roleLayer === 'reception') push(session);
  }
  for (const session of sessions) push(session);
  for (const session of ordered) {
    const slots = parseRosterSlotsFromMetadata(session.metadataJson);
    if (slots.length > 0) return slots;
  }
  return [];
}
