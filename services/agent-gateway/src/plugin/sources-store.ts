/**
 * Plugin market sources — GitHub repositories the market aggregates.
 *
 * A source is stored by its natural key `owner/repo` (stable, deduped).
 * `ref` is optional (defaults to the repo default branch via `HEAD`).
 */

import { parseGitHubRef } from '@openAwork/skill-registry';
import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';

export interface PluginSource {
  /** Natural key: `owner/repo`. */
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly ref?: string;
  readonly enabled: boolean;
  readonly createdAt: string;
}

export class PluginSourceError extends Error {
  override name = 'PluginSourceError';
}

interface PluginSourceRow {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly ref: string | null;
  readonly enabled: number;
  readonly created_at: string;
}

function toSource(row: PluginSourceRow): PluginSource {
  return {
    id: row.id,
    name: row.name,
    repo: row.repo,
    ...(row.ref === null ? {} : { ref: row.ref }),
    enabled: row.enabled === 1,
    createdAt: row.created_at,
  };
}

/**
 * Normalize user input into `{ repo, ref }`. Accepts `owner/repo`,
 * `owner/repo@tag`, and `https://github.com/owner/repo` (parsed by the
 * skill-registry helper for consistent validation).
 */
export function normalizePluginRepoInput(input: string): { repo: string; ref?: string } {
  let parsed: { owner: string; repo: string; ref?: string };
  try {
    parsed = parseGitHubRef(input.trim());
  } catch (err) {
    throw new PluginSourceError(err instanceof Error ? err.message : String(err));
  }
  return {
    repo: `${parsed.owner}/${parsed.repo}`,
    ...(parsed.ref === undefined ? {} : { ref: parsed.ref }),
  };
}

export function listPluginSources(): readonly PluginSource[] {
  // 惰性播种：只在「一条源都没有」时插一次，进程内只检查一次。
  // 用户加了任意自己的源后表非空，就不会再被内置源打扰。
  if (!seedChecked) {
    seedChecked = true;
    ensureDefaultPluginSources();
  }
  return queryPluginSources();
}

function queryPluginSources(): readonly PluginSource[] {
  return sqliteAll<PluginSourceRow>(
    'SELECT id, name, repo, ref, enabled, created_at FROM plugin_sources ORDER BY created_at ASC, id ASC',
  ).map(toSource);
}

/**
 * 内置默认插件源。
 *
 * **为什么需要**：市场页首次打开时源列表是空的，用户看到的是「还没有来源」——
 * 他会以为插件市场坏了，而不是「需要自己加一个仓库」。内置一个源，开箱就能看到
 * 可装的示例插件。
 *
 * **不要在这里写死某个人的仓库**：fork 这个项目的人会看到原作者的插件列表，
 * 而他自己什么也没配。所以默认值优先取环境变量 `OPENAWORK_PLUGIN_MARKET_SOURCES`
 * （逗号分隔的 `owner/repo`，可带 `@ref`），没配时才用下面这个「本项目官方仓库」。
 *
 * **前置条件**：仓库必须**公开可访问**且根目录有 `openawork-plugins.json`。
 * 仓库私有会让这条源变成 `failedSources` 里的一条错误；没有清单文件时市场会回退成
 * 「把整个仓库当成一个插件」（对多包 monorepo 是误判）。
 */
export const DEFAULT_PLUGIN_SOURCES: readonly { readonly repo: string; readonly name: string }[] = [
  { repo: 'Await-d/OpenAWork', name: 'OpenAWork 示例插件' },
];

/** 覆盖内置源的环变量（逗号分隔的 `owner/repo[@ref]`）。 */
export const PLUGIN_MARKET_SOURCES_ENV = 'OPENAWORK_PLUGIN_MARKET_SOURCES';

/**
 * 解析生效的默认源列表。
 *
 * 环境变量存在但**全部条目非法**时回落到内置常量——写错一个变量名不应该
 * 让市场变成空的（那正是这个功能要解决的问题）。
 */
export function resolveDefaultPluginSources(): readonly {
  readonly repo: string;
  readonly name: string;
}[] {
  const raw = globalThis.process?.env?.[PLUGIN_MARKET_SOURCES_ENV];
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_PLUGIN_SOURCES;
  const parsed: { repo: string; name: string }[] = [];
  for (const entry of raw.split(',')) {
    const spec = entry.trim();
    if (spec.length === 0) continue;
    try {
      const repo = normalizePluginRepoInput(spec).repo;
      parsed.push({ repo, name: repo });
    } catch {
      // 单条写错就跳过，其余照用。
    }
  }
  return parsed.length > 0 ? parsed : DEFAULT_PLUGIN_SOURCES;
}

let seedChecked = false;

/**
 * 表为空时插入内置源。
 *
 * 三条失败隔离，缺一即把「便利功能」变成「市场整体不可用」：
 *   1. **查询**失败（表缺失 / DB 未连接）直接返回——不要把它当成「表为空」去写库；
 *   2. 单个源写入失败只跳过（仓库名非法等）；
 *   3. 整体异常不外抛——`listPluginSources` 是读路径，它无权把市场变成 500。
 */
export function ensureDefaultPluginSources(): void {
  try {
    if (queryPluginSources().length > 0) return;
    for (const source of resolveDefaultPluginSources()) {
      try {
        addPluginSource({ repo: source.repo, name: source.name });
      } catch {
        // 单条写错就跳过，其余照用。
      }
    }
  } catch {
    // 播种是附加能力：失败就让市场返回它本来的（空）列表。
  }
}

/** Test-only: 让下一次 `listPluginSources` 重新检查播种。 */
export function _resetPluginSourceSeedForTest(): void {
  seedChecked = false;
}

export function getPluginSource(id: string): PluginSource | undefined {
  const row = sqliteGet<PluginSourceRow>(
    'SELECT id, name, repo, ref, enabled, created_at FROM plugin_sources WHERE id = ? LIMIT 1',
    [id],
  );
  return row === undefined ? undefined : toSource(row);
}

export function addPluginSource(input: {
  readonly repo: string;
  readonly ref?: string;
  readonly name?: string;
}): PluginSource {
  const normalized = normalizePluginRepoInput(input.repo);
  const ref = input.ref?.trim() || normalized.ref;
  const name = input.name?.trim() || normalized.repo;
  sqliteRun(
    `INSERT INTO plugin_sources (id, name, repo, ref, enabled, updated_at)
     VALUES (?, ?, ?, ?, 1, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       ref = excluded.ref,
       enabled = 1,
       updated_at = datetime('now')`,
    [normalized.repo, name, normalized.repo, ref ?? null],
  );
  const source = getPluginSource(normalized.repo);
  if (!source) {
    throw new PluginSourceError(`保存插件源失败：${normalized.repo}`);
  }
  return source;
}

export function removePluginSource(id: string): boolean {
  const existing = getPluginSource(id);
  if (!existing) return false;
  sqliteRun('DELETE FROM plugin_sources WHERE id = ?', [id]);
  return true;
}
