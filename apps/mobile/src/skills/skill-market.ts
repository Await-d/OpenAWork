/**
 * Skills 市场 / 本地技能 / 注册源的响应归一化与输入校验。
 *
 * 网关返回的是 `unknown` 透传载荷，字段名存在历史兼容（`displayName` vs `name`、
 * `skillId` vs `id`），在这里统一收敛为稳定的视图模型，UI 不再逐字段做类型守卫。
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => readString(item)).filter((item): item is string => item !== null);
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export interface SkillMarketItem {
  id: string;
  name: string;
  version: string;
  description: string;
  category: string;
  tags: string[];
  author: string | null;
  sourceId: string;
  installable: boolean;
}

export interface SkillSearchPage {
  skills: SkillMarketItem[];
  total: number;
}

function parseSkillEntry(raw: unknown): SkillMarketItem | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = readString(rec['id']) ?? readString(rec['skillId']);
  if (!id) return null;
  const sourceId = readString(rec['sourceId']) ?? readString(rec['source']) ?? '';
  return {
    id,
    name: readString(rec['displayName']) ?? readString(rec['name']) ?? id,
    version: readString(rec['version']) ?? '',
    description: readString(rec['description']) ?? '',
    category: readString(rec['category']) ?? 'other',
    tags: readStringArray(rec['tags']),
    author: readString(rec['author']),
    sourceId,
    installable: rec['installable'] !== false && sourceId !== 'builtin',
  };
}

export function dedupeSkillMarketItems(items: SkillMarketItem[]): SkillMarketItem[] {
  const seen = new Set<string>();
  const result: SkillMarketItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  return result;
}

export function appendSkillMarketItems(
  existing: SkillMarketItem[],
  incoming: SkillMarketItem[],
): SkillMarketItem[] {
  return dedupeSkillMarketItems([...existing, ...incoming]);
}

export function parseSkillSearchResponse(payload: unknown): SkillSearchPage {
  const rec = asRecord(payload);
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(rec?.['skills'])
      ? (rec?.['skills'] as unknown[])
      : Array.isArray(rec?.['items'])
        ? (rec?.['items'] as unknown[])
        : [];
  const skills = dedupeSkillMarketItems(
    rawList
      .map((item) => parseSkillEntry(item))
      .filter((item): item is SkillMarketItem => item !== null),
  );
  const rawTotal = readFiniteNumber(rec?.['total']);
  return {
    skills,
    total: rawTotal !== null && rawTotal >= 0 ? rawTotal : skills.length,
  };
}

export interface SkillDetailView extends SkillMarketItem {
  license: string;
  readme: string;
  permissions: string[];
  changelog: string;
}

export function parseSkillDetailResponse(payload: unknown): SkillDetailView | null {
  const base = parseSkillEntry(payload);
  if (!base) return null;
  const rec = asRecord(payload);
  if (!rec) return null;
  return {
    ...base,
    license: readString(rec['license']) ?? '',
    readme: readString(rec['readme']) ?? readString(rec['readmeMarkdown']) ?? '',
    permissions: readStringArray(rec['permissions']),
    changelog: readString(rec['changelog']) ?? '',
  };
}

export interface LocalSkillItem {
  id: string;
  name: string;
  version: string;
  description: string;
  dirPath: string;
  workspaceRelativePath: string;
  installed: boolean;
}

export function parseLocalSkills(payload: unknown): LocalSkillItem[] {
  const rec = asRecord(payload);
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(rec?.['skills'])
      ? (rec?.['skills'] as unknown[])
      : [];
  const seen = new Set<string>();
  const skills: LocalSkillItem[] = [];
  for (const item of rawList) {
    const itemRec = asRecord(item);
    if (!itemRec) continue;
    const dirPath = readString(itemRec['dirPath']);
    if (!dirPath) continue;
    const id = readString(itemRec['id']) ?? readString(itemRec['name']) ?? dirPath;
    if (seen.has(id)) continue;
    seen.add(id);
    skills.push({
      id,
      name: readString(itemRec['displayName']) ?? readString(itemRec['name']) ?? id,
      version: readString(itemRec['version']) ?? '',
      description: readString(itemRec['description']) ?? '',
      dirPath,
      workspaceRelativePath: readString(itemRec['workspaceRelativePath']) ?? '',
      installed: itemRec['installed'] === true,
    });
  }
  return skills;
}

export function filterLocalSkills(skills: LocalSkillItem[], query: string): LocalSkillItem[] {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return skills;
  return skills.filter((skill) =>
    [skill.id, skill.name, skill.description, skill.workspaceRelativePath]
      .join(' ')
      .toLowerCase()
      .includes(normalized),
  );
}

export interface SkillRegistrySourceItem {
  id: string;
  name: string;
  url: string;
  type: string;
  trust: string;
  enabled: boolean;
  readonly: boolean;
  priority: number;
  cachedSkillCount: number;
  lastSyncError: string | null;
}

export function parseSkillRegistrySources(payload: unknown): SkillRegistrySourceItem[] {
  const rec = asRecord(payload);
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(rec?.['sources'])
      ? (rec?.['sources'] as unknown[])
      : [];
  const sources: SkillRegistrySourceItem[] = [];
  for (const item of rawList) {
    const itemRec = asRecord(item);
    if (!itemRec) continue;
    const id = readString(itemRec['id']);
    if (!id) continue;
    sources.push({
      id,
      name: readString(itemRec['name']) ?? id,
      url: readString(itemRec['url']) ?? '',
      type: readString(itemRec['type']) ?? 'community',
      trust: readString(itemRec['trust']) ?? 'untrusted',
      enabled: readBoolean(itemRec['enabled'], true),
      readonly: itemRec['readonly'] === true || itemRec['readOnly'] === true,
      priority: readFiniteNumber(itemRec['priority']) ?? 0,
      cachedSkillCount: readFiniteNumber(itemRec['cachedSkillCount']) ?? 0,
      lastSyncError: readString(itemRec['lastSyncError']),
    });
  }
  return sources;
}

export function describeSkillSourceType(type: string): string {
  switch (type.toLowerCase()) {
    case 'official':
      return '官方';
    case 'community':
      return '社区';
    case 'enterprise':
      return '企业';
    case 'local':
      return '本地';
    default:
      return type || '未知';
  }
}

export function describeSkillTrust(trust: string): string {
  switch (trust.toLowerCase()) {
    case 'full':
      return '完全信任';
    case 'verified':
      return '已校验';
    case 'untrusted':
      return '未信任';
    default:
      return trust || '未信任';
  }
}

export function normalizeRegistrySourceUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function buildRegistrySourceInput(
  rawName: string,
  rawUrl: string,
): { name: string; url: string } {
  const url = rawUrl.trim();
  const name = rawName.trim() || url;
  return { name, url };
}
