/**
 * 插件市场响应归一化与 GitHub 来源输入解析。
 *
 * 市场条目来自多个 GitHub 仓库的 `openawork-plugins.json`，字段可能缺失；
 * 这里把字符串裁剪、路径与引用补齐，并跳过无法安装的脏条目。
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export interface PluginMarketSourceItem {
  id: string;
  name: string;
  repo: string;
  ref: string | null;
  enabled: boolean;
}

export interface PluginMarketEntryItem {
  id: string;
  name: string;
  description: string;
  version: string | null;
  author: string | null;
  path: string;
  sourceId: string;
  sourceName: string;
  repo: string;
  ref: string | null;
  fallback: boolean;
}

export interface PluginMarketFailedSource {
  sourceId: string;
  error: string;
}

export interface PluginMarketListingView {
  entries: PluginMarketEntryItem[];
  failedSources: PluginMarketFailedSource[];
}

export interface PluginMarketDetailView {
  entry: PluginMarketEntryItem;
  readme: string;
  repoUrl: string;
}

export function parsePluginMarketSources(payload: unknown): PluginMarketSourceItem[] {
  const rec = asRecord(payload);
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(rec?.['sources'])
      ? (rec?.['sources'] as unknown[])
      : [];
  const sources: PluginMarketSourceItem[] = [];
  for (const item of rawList) {
    const itemRec = asRecord(item);
    if (!itemRec) continue;
    const repo = readString(itemRec['repo']) ?? readString(itemRec['id']);
    if (!repo) continue;
    const id = readString(itemRec['id']) ?? repo;
    sources.push({
      id,
      name: readString(itemRec['name']) ?? id,
      repo,
      ref: readString(itemRec['ref']),
      enabled: itemRec['enabled'] !== false,
    });
  }
  return sources;
}

function parsePluginMarketEntry(raw: unknown): PluginMarketEntryItem | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const repo = readString(rec['repo']);
  if (!repo) return null;
  const sourceId = readString(rec['sourceId']) ?? repo;
  const name = readString(rec['name']) ?? readString(rec['id']);
  if (!name) return null;
  const id = readString(rec['id']) ?? `${sourceId}/${name}`;
  return {
    id,
    name,
    description: readString(rec['description']) ?? '',
    version: readString(rec['version']),
    author: readString(rec['author']),
    path: (readString(rec['path']) ?? '').replace(/^\/+|\/+$/g, ''),
    sourceId,
    sourceName: readString(rec['sourceName']) ?? sourceId,
    repo,
    ref: readString(rec['ref']),
    fallback: rec['fallback'] === true,
  };
}

export function parsePluginMarketListing(payload: unknown): PluginMarketListingView {
  const rec = asRecord(payload) ?? {};
  const rawEntries = Array.isArray(rec['entries']) ? (rec['entries'] as unknown[]) : [];
  const entries = rawEntries
    .map((item) => parsePluginMarketEntry(item))
    .filter((item): item is PluginMarketEntryItem => item !== null);

  const rawFailed = Array.isArray(rec['failedSources']) ? (rec['failedSources'] as unknown[]) : [];
  const failedSources: PluginMarketFailedSource[] = [];
  for (const item of rawFailed) {
    const itemRec = asRecord(item);
    if (!itemRec) continue;
    const sourceId = readString(itemRec['sourceId']);
    if (!sourceId) continue;
    failedSources.push({
      sourceId,
      error: readString(itemRec['error']) ?? '读取失败',
    });
  }

  return { entries, failedSources };
}

export function parsePluginMarketDetail(payload: unknown): PluginMarketDetailView | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  const entry = parsePluginMarketEntry(rec['entry']);
  if (!entry) return null;
  return {
    entry,
    readme: readString(rec['readme']) ?? '',
    repoUrl: readString(rec['repoUrl']) ?? `https://github.com/${entry.repo}`,
  };
}

/**
 * 解析 `owner/repo`、`owner/repo@ref` 或 GitHub 仓库链接为网关接受的来源入参。
 * 无法识别时返回 `null`。
 */
export function normalizePluginSourceInput(raw: string): { repo: string; ref?: string } | null {
  let text = raw.trim();
  if (!text) return null;
  text = text.replace(/^https?:\/\/(?:www\.)?github\.com\//i, '');
  text = text.replace(/^github\.com\//i, '');
  text = text.replace(/[?#].*$/, '');
  text = text.replace(/\.git$/i, '');
  text = text.replace(/\/+$/, '');

  let ref: string | undefined;
  const atIndex = text.lastIndexOf('@');
  if (atIndex > 0) {
    const candidateRef = text.slice(atIndex + 1).trim();
    const beforeAt = text.slice(0, atIndex);
    if (candidateRef.length > 0 && beforeAt.includes('/')) {
      ref = candidateRef;
      text = beforeAt;
    }
  }

  const parts = text.split('/').filter((part) => part.length > 0);
  if (parts.length < 2) return null;
  const owner = parts[0] ?? '';
  const repo = parts[1] ?? '';
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
  return ref ? { repo: `${owner}/${repo}`, ref } : { repo: `${owner}/${repo}` };
}

export function buildPluginGithubInstallInput(entry: PluginMarketEntryItem): {
  repo: string;
  ref?: string;
  path?: string;
  name: string;
} {
  return {
    repo: entry.repo,
    ...(entry.ref === null ? {} : { ref: entry.ref }),
    ...(entry.path.length > 0 ? { path: entry.path } : {}),
    name: entry.name,
  };
}
