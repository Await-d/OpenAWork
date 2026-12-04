/**
 * 工作区级 MCP 默认白名单。
 *
 * 定位是**白名单**而不是**配置层**：它只决定「本工作区下、会话未显式声明绑定
 * 时，默认能看到哪些 MCP server」，不改变任何 server 的归属、凭据与连接池键。
 *
 * 为什么不建独立表：一旦有 `workspace_mcp_servers` 这样一张表，就会有人往里写
 * `enabled` / 凭据 / transport，配置作用域会自己长出来 —— 而连接池键
 * （`serverId:fingerprint`）没有 workspace 维度，多出来的配置层会直接导致同一个
 * server 在每个工作区各连一份。复用 `user_settings` 的单键 JSON 让这件事在结构上
 * 就做不到。
 *
 * 存储形如：
 *   key = `workspace_mcp_defaults`
 *   value = { "/abs/workspace/root": ["github", "filesystem"] }
 *
 * 语义边界（与 `listMcpToolsForConfiguredServers` 的既有约定一致）：
 *   - 白名单只做**可见性过滤**，`enabled: false` 的短路在它之前，因此被工作区
 *     绑定的已关闭 server 依然不可见；
 *   - 团队会话的「最小授权」（空名单 = 只有内置）优先于工作区默认；
 *   - 会话显式写了 `requestedMcpServers`（哪怕是空数组）就以会话为准。
 */

import { sqliteGet, sqliteRun } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

export const WORKSPACE_MCP_DEFAULTS_KEY = 'workspace_mcp_defaults';

interface UserSettingRow {
  value: string;
}

function normalizeServerIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const id = entry.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * 读取某个工作区的默认 MCP 白名单。
 *
 * 任何异常都降级为空数组：这张表是「优化可见面」的辅助配置，读失败必须等价于
 * 「没有配置」（即保持既有行为），不能把一个可选的便利功能变成阻断会话的故障点。
 */
export function readWorkspaceMcpDefaults(userId: string, workspaceRoot: string | null): string[] {
  if (!userId || !workspaceRoot) return [];
  try {
    const row = sqliteGet<UserSettingRow>(
      'SELECT value FROM user_settings WHERE user_id = ? AND key = ?',
      [userId, WORKSPACE_MCP_DEFAULTS_KEY],
    );
    if (!row?.value) return [];
    const parsed: unknown = JSON.parse(row.value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    return normalizeServerIds((parsed as Record<string, unknown>)[workspaceRoot]);
  } catch (error) {
    logGatewayWarn('[mcp] Failed to read workspace MCP defaults:', error);
    return [];
  }
}

/**
 * 写入某个工作区的默认 MCP 白名单。
 *
 * 传空数组等于**清除**该工作区的配置（键被删掉），而不是「绑定一个空名单」——
 * 后者的语义是「这个工作区只能用内置 MCP」，那是团队最小授权才有的含义，
 * 不该由一个空的默认值意外触发。
 */
export function writeWorkspaceMcpDefaults(
  userId: string,
  workspaceRoot: string,
  serverIds: readonly string[],
): void {
  if (!userId || !workspaceRoot) return;

  let existing: Record<string, unknown> = {};
  try {
    const row = sqliteGet<UserSettingRow>(
      'SELECT value FROM user_settings WHERE user_id = ? AND key = ?',
      [userId, WORKSPACE_MCP_DEFAULTS_KEY],
    );
    if (row?.value) {
      const parsed: unknown = JSON.parse(row.value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    }
  } catch (error) {
    // 解析失败时从空对象重建：覆盖一份坏 JSON 比让它永久生效更好。
    logGatewayWarn('[mcp] Failed to parse existing workspace MCP defaults, rebuilding:', error);
    existing = {};
  }

  const normalized = normalizeServerIds(serverIds);
  const next: Record<string, unknown> = { ...existing };
  if (normalized.length > 0) {
    next[workspaceRoot] = normalized;
  } else {
    delete next[workspaceRoot];
  }

  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [userId, WORKSPACE_MCP_DEFAULTS_KEY, JSON.stringify(next)],
  );
}

export interface ResolveSessionMcpAllowlistInput {
  /** 会话 metadata 里的 `requestedMcpServers` 原值（可能是 undefined / 非数组）。 */
  explicit: unknown;
  /** 本工作区的默认白名单（`readWorkspaceMcpDefaults` 的结果）。 */
  workspaceDefaults: readonly string[];
  /** 是否为团队会话（空名单在团队层表示「只有内置 MCP」）。 */
  isTeamSession: boolean;
}

/**
 * 解析本会话最终生效的 MCP 白名单。
 *
 * 返回值语义与 `listMcpToolsForSession` 的 `allowedServerIds` 完全对应：
 *   - `undefined`  → 不过滤（chat 个人会话：用全部）
 *   - `[]`         → 只保留内置 MCP（团队最小授权）
 *   - `[...ids]`   → 只保留命中的 server（内置始终保留）
 *
 * 优先级：会话显式声明 > 工作区默认 > 不过滤。
 * **会话显式声明「空数组」也以会话为准** —— 现有实现把它归入「未限制」，
 * 这里逐字保持，不顺手改语义（改它会让「显式解绑」在 chat 会话里失效）。
 */
export function resolveSessionMcpAllowlist(
  input: ResolveSessionMcpAllowlistInput,
): string[] | undefined {
  const explicitPresent = Array.isArray(input.explicit);
  const effective = explicitPresent
    ? normalizeServerIds(input.explicit)
    : normalizeServerIds(input.workspaceDefaults);

  if (effective.length > 0) return effective;
  return input.isTeamSession ? [] : undefined;
}

export interface ResolveSessionMcpAllowlistForSessionInput {
  explicit: unknown;
  isTeamSession: boolean;
  userId: string;
  /**
   * 惰性解析会话工作区根。
   *
   * **必须是回调而不是值**：本模块不能静态依赖 `session-workspace-resolution.js`
   * —— 那条链会拉进 `session-workspace-metadata.js` → `workspace-paths.ts`，而后者
   * 在模块加载期就要 `infra/db.js` 的 `WORKSPACE_ROOTS`。任何 mock 了 `infra/db.js`
   * 的既有测试（沙箱、权限边界等）都会在加载期就炸掉，且报错与它们测的东西毫无关系。
   *
   * 回调同时保留了「显式声明时不解析」的短路：调用方负责把递归解析塞进这个闭包。
   */
  resolveWorkspaceRoot: () => string | null;
}

/**
 * 会话视角的便捷入口：把「会话显式声明 → 工作区默认 → 不过滤」三级回落收在一处。
 *
 * **三个调用点必须共用它**（flat chat / flat team / legacy 执行作用域），否则同一
 * 个会话在不同路径下会拿到不同白名单：flat 模式走 `stream.ts` 的扁平工具注入，
 * legacy 模式（`OPENAWORK_DISABLE_MCP_FLAT_TOOLS=1`）走 `mcp_list_tools` /
 * `mcp_call` 的 `buildSessionMcpExecutionScope`——只改前者时，工作区默认在 legacy
 * 部署里完全不生效（当前生产就是 legacy）。
 *
 * **显式声明时不调 `resolveWorkspaceRoot`**：工作区解析会递归遍历父会话链，而显式
 * 声明的会话根本用不到它。执行作用域是每次工具调用都会算的路径，这个短路省掉的
 * 是「每调一次工具多跑一次递归查询」。
 */
export function resolveSessionMcpAllowlistForSession(
  input: ResolveSessionMcpAllowlistForSessionInput,
): string[] | undefined {
  const workspaceDefaults = Array.isArray(input.explicit)
    ? []
    : readWorkspaceMcpDefaults(input.userId, input.resolveWorkspaceRoot());
  return resolveSessionMcpAllowlist({
    explicit: input.explicit,
    isTeamSession: input.isTeamSession,
    workspaceDefaults,
  });
}
