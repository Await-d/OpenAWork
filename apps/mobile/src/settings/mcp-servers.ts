/**
 * 移动端 MCP 服务配置的网关适配层与纯展示/表单逻辑。
 *
 * 配置真相源是网关 `/settings/mcp-servers`（与 Web 设置页一致）；本地 SQLite
 * 不再保存一份会与网关分叉的 MCP 列表。
 *
 * 网关 PUT 使用严格 Zod schema：顶层不允许未知字段，SSE 需要 url、stdio 需要
 * command（仅在启用时强制）。这里的表单构造与 payload 清洗都对齐该 schema，
 * 并保留编辑时未修改的 source / builtin / builtinKind / required / oauth 等字段。
 */

import { createSettingsClient } from '@openAwork/web-client';

export interface McpGatewayPayload {
  servers: Record<string, unknown>[];
  builtinServers: Record<string, unknown>[];
}

export type McpTransport = 'sse' | 'stdio';

export type McpConnectionStatus =
  'connected' | 'connecting' | 'disconnected' | 'disabled' | 'error';

export interface McpServerSummary {
  id: string;
  name: string;
  endpoint: string;
  enabled: boolean;
  transport: McpTransport;
  builtin: boolean;
  builtinKind: string | null;
  protectedBuiltin: boolean;
  disabledTools: string[];
  timeoutMs: number | null;
  source: string | null;
}

export interface McpBuiltinServerSummary {
  id: string;
  name: string;
  transport: McpTransport;
  enabled: boolean;
  required: boolean;
  builtinKind: string | null;
  overridden: boolean;
}

export interface McpServerStatusEntry {
  id: string;
  name: string;
  status: McpConnectionStatus;
  enabled: boolean;
  builtin: boolean;
  toolCount: number;
  disabledTools: string[];
  error: string | null;
  type: string;
}

export interface McpRetryResult {
  serverId: string;
  serverName: string;
  status: 'connected' | 'error' | 'disabled';
  toolCount: number;
  durationMs: number;
  error: string | null;
}

export interface McpServerFormValues {
  id: string;
  name: string;
  transport: McpTransport;
  enabled: boolean;
  timeoutMs: string;
  disabledTools: string;
  url: string;
  headers: string;
  command: string;
  args: string;
  cwd: string;
  env: string;
}

export interface ValidateMcpServerFormOptions {
  existingServers?: readonly Record<string, unknown>[];
  editingId?: string;
}

/** 网关 strict schema 允许的全部顶层字段。 */
const MCP_SERVER_STRICT_KEYS = [
  'id',
  'name',
  'transport',
  'type',
  'url',
  'command',
  'args',
  'cwd',
  'env',
  'required',
  'builtin',
  'builtinKind',
  'source',
  'enabled',
  'disabledTools',
  'timeoutMs',
  'headers',
  'oauth',
] as const;

const ALLOWED_MCP_SERVER_KEYS = new Set<string>(MCP_SERVER_STRICT_KEYS);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toRecordList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const records: Record<string, unknown>[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (record) {
      records.push(record);
    }
  }
  return records;
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function normalizeTransport(raw: Record<string, unknown>): McpTransport {
  const transport = raw['transport'];
  if (transport === 'stdio') return 'stdio';
  if (transport === 'sse') return 'sse';
  const legacyType = raw['type'];
  if (legacyType === 'stdio') return 'stdio';
  if (legacyType === 'sse') return 'sse';
  const url = typeof raw['url'] === 'string' ? raw['url'].trim() : '';
  const command = typeof raw['command'] === 'string' ? raw['command'].trim() : '';
  if (command && !url) return 'stdio';
  return 'sse';
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

export function parseMcpServersPayload(payload: unknown): McpGatewayPayload {
  const root = asRecord(payload) ?? {};
  return {
    servers: toRecordList(root['servers']),
    builtinServers: toRecordList(root['builtinServers']),
  };
}

export function describeMcpServer(raw: Record<string, unknown>): McpServerSummary {
  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
  const rawName = typeof raw['name'] === 'string' ? raw['name'].trim() : '';
  const url = typeof raw['url'] === 'string' ? raw['url'].trim() : '';
  const command = typeof raw['command'] === 'string' ? raw['command'].trim() : '';
  const args = readStringArray(raw['args']);
  const rawTransport = typeof raw['transport'] === 'string' ? raw['transport'] : '';
  const legacyType = typeof raw['type'] === 'string' ? raw['type'] : '';
  const builtinKind = typeof raw['builtinKind'] === 'string' ? raw['builtinKind'] : null;
  const timeoutRaw = raw['timeoutMs'];
  const source = typeof raw['source'] === 'string' ? raw['source'] : null;

  let endpoint = '';
  if (url) {
    endpoint = url;
  } else if (command) {
    endpoint = [command, ...args].join(' ');
  } else if (rawTransport) {
    endpoint = rawTransport;
  } else if (legacyType) {
    endpoint = legacyType;
  }

  return {
    id,
    name: rawName || id || '未命名服务',
    endpoint: endpoint || '—',
    enabled: raw['enabled'] !== false,
    transport: normalizeTransport(raw),
    builtin: raw['builtin'] === true,
    builtinKind,
    protectedBuiltin: builtinKind === 'virtual' || builtinKind === 'adapter',
    disabledTools: normalizeStringList(raw['disabledTools']),
    timeoutMs: typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw) ? timeoutRaw : null,
    source,
  };
}

export function toMcpServerSummaries(servers: Record<string, unknown>[]): McpServerSummary[] {
  return servers.map(describeMcpServer);
}

/**
 * 内置服务只读视图：显示名称、传输、生效的启用态与 required 状态。
 * 如果用户在主列表中保存了同 id 的覆盖配置，以覆盖配置的 enabled 为准。
 */
export function toMcpBuiltinSummaries(
  builtinServers: readonly Record<string, unknown>[],
  userServers: readonly Record<string, unknown>[] = [],
): McpBuiltinServerSummary[] {
  const overrides = new Map<string, Record<string, unknown>>();
  for (const server of userServers) {
    const id = typeof server['id'] === 'string' ? server['id'].trim() : '';
    if (id) overrides.set(id, server);
  }
  return builtinServers.map((builtin) => {
    const summary = describeMcpServer(builtin);
    const override = overrides.get(summary.id);
    return {
      id: summary.id,
      name: summary.name,
      transport: summary.transport,
      enabled: override ? describeMcpServer(override).enabled : summary.enabled,
      required: builtin['required'] === true,
      builtinKind: summary.builtinKind,
      overridden: override !== undefined,
    };
  });
}

/** 兼容旧调用：直接构建一条最小 SSE 用户服务记录。 */
export function buildMcpServerRecord(input: {
  id: string;
  name: string;
  url: string;
}): Record<string, unknown> {
  return {
    id: input.id,
    name: input.name,
    transport: 'sse',
    url: input.url,
    enabled: true,
  };
}

export function setMcpServerEnabled(
  servers: Record<string, unknown>[],
  id: string,
  enabled: boolean,
): Record<string, unknown>[] {
  return servers.map((server) => (server['id'] === id ? { ...server, enabled } : server));
}

// ── 表单解析 / 序列化 ────────────────────────────────────────────────────

/**
 * 解析 `key=value` 输入（每行一项）。空行跳过，重复键以后出现的为准，
 * 键与值都会 trim。格式不合法的行直接忽略——调用方需要用户可读报错时
 * 走 `validateMcpServerForm`。
 */
export function parseMcpKeyValueLines(input: string): Record<string, string> {
  return parseMcpKeyValueLinesWithIssues(input, '').values;
}

function parseMcpKeyValueLinesWithIssues(
  input: string,
  label: string,
): { values: Record<string, string>; errors: string[] } {
  const values: Record<string, string> = {};
  const errors: string[] = [];
  const lines = input.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? '';
    const line = rawLine.trim();
    if (!line) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      if (label) {
        errors.push(`${label} 第 ${index + 1} 行格式应为 key=value`);
      }
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    const value = line.slice(eqIndex + 1).trim();
    if (!key) {
      if (label) {
        errors.push(`${label} 第 ${index + 1} 行缺少键名`);
      }
      continue;
    }
    if (key.length > 160) {
      if (label) {
        errors.push(`${label} 第 ${index + 1} 行键名过长（最多 160 字符）`);
      }
      continue;
    }
    if (value.length > 2000) {
      if (label) {
        errors.push(`${label} 第 ${index + 1} 行值过长（最多 2000 字符）`);
      }
      continue;
    }
    values[key] = value;
  }
  return { values, errors };
}

export function formatMcpKeyValueLines(record: unknown): string {
  const root = asRecord(record);
  if (!root) return '';
  const lines: string[] = [];
  for (const [key, value] of Object.entries(root)) {
    if (typeof value !== 'string') continue;
    lines.push(`${key}=${value}`);
  }
  return lines.join('\n');
}

/**
 * 解析 args 文本：空白 / 换行分隔，支持单引号、双引号与反斜杠转义；
 * 结果 trim 并去重（保持首次出现顺序）。
 */
export function parseMcpArgsInput(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let index = 0; index < input.length; index += 1) {
    const ch = input.charAt(index);
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && index + 1 < input.length) {
        index += 1;
        current += input.charAt(index);
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '\\' && index + 1 < input.length) {
      index += 1;
      current += input.charAt(index);
      continue;
    }
    if (/\s/.test(ch)) {
      const token = current.trim();
      if (token) tokens.push(token);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) tokens.push(tail);

  const result: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    result.push(token);
  }
  return result;
}

export function formatMcpArgsInput(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg.length === 0) return '""';
      if (!/[\s"'\\]/.test(arg)) return arg;
      return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    })
    .join(' ');
}

export function parseMcpDisabledToolsInput(input: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const rawToken of input.split(/[\n,]+/)) {
    const trimmed = rawToken.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function isValidMcpServerUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2000) return false;
  if (/\s/.test(trimmed)) return false;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s/?#]+(?:[/?#]\S*)?$/.test(trimmed)) {
    return false;
  }
  if (typeof URL !== 'function') return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol.length > 1;
  } catch {
    return false;
  }
}

export function createEmptyMcpServerFormValues(): McpServerFormValues {
  return {
    id: '',
    name: '',
    transport: 'sse',
    enabled: true,
    timeoutMs: '',
    disabledTools: '',
    url: '',
    headers: '',
    command: '',
    args: '',
    cwd: '',
    env: '',
  };
}

export function createMcpServerFormValues(raw?: Record<string, unknown>): McpServerFormValues {
  const empty = createEmptyMcpServerFormValues();
  if (!raw) return empty;
  const args = raw['args'];
  const timeout = raw['timeoutMs'];
  return {
    ...empty,
    id: typeof raw['id'] === 'string' ? raw['id'] : '',
    name: typeof raw['name'] === 'string' ? raw['name'] : '',
    transport: normalizeTransport(raw),
    enabled: raw['enabled'] !== false,
    timeoutMs: typeof timeout === 'number' && Number.isFinite(timeout) ? String(timeout) : '',
    disabledTools: normalizeStringList(raw['disabledTools']).join(', '),
    url: typeof raw['url'] === 'string' ? raw['url'] : '',
    headers: formatMcpKeyValueLines(raw['headers']),
    command: typeof raw['command'] === 'string' ? raw['command'] : '',
    args: Array.isArray(args) ? formatMcpArgsInput(readStringArray(args)) : '',
    cwd: typeof raw['cwd'] === 'string' ? raw['cwd'] : '',
    env: formatMcpKeyValueLines(raw['env']),
  };
}

export function validateMcpServerForm(
  values: McpServerFormValues,
  options: ValidateMcpServerFormOptions = {},
): string[] {
  const errors: string[] = [];
  const id = values.id.trim();
  const name = values.name.trim();
  if (!id) {
    errors.push('服务 ID 不能为空');
  } else if (id.length > 100) {
    errors.push('服务 ID 最长 100 字符');
  }
  if (!name) {
    errors.push('服务名称不能为空');
  } else if (name.length > 120) {
    errors.push('服务名称最长 120 字符');
  }
  if (values.transport !== 'sse' && values.transport !== 'stdio') {
    errors.push('传输类型必须为 sse 或 stdio');
  }
  if (id && options.existingServers) {
    const editingId = options.editingId?.trim() ?? '';
    const duplicated = options.existingServers.some((server) => {
      const existingId = typeof server['id'] === 'string' ? server['id'].trim() : '';
      return existingId === id && existingId !== editingId;
    });
    if (duplicated) {
      errors.push(`服务 ID「${id}」已存在`);
    }
  }

  if (values.transport === 'sse') {
    const url = values.url.trim();
    if (!url) {
      if (values.enabled) {
        errors.push('启用 SSE 服务时必须填写 URL');
      }
    } else if (!isValidMcpServerUrl(url)) {
      errors.push('URL 格式无效（需为 http:// 或 https:// 等完整地址，最长 2000 字符）');
    }
    errors.push(...parseMcpKeyValueLinesWithIssues(values.headers, 'Headers').errors);
  } else if (values.transport === 'stdio') {
    const command = values.command.trim();
    if (!command) {
      if (values.enabled) {
        errors.push('启用 stdio 服务时必须填写命令');
      }
    } else if (command.length > 300) {
      errors.push('命令最长 300 字符');
    }
    const args = parseMcpArgsInput(values.args);
    if (args.length > 80) {
      errors.push('args 最多 80 项');
    }
    if (args.some((arg) => arg.length > 300)) {
      errors.push('单条 args 最长 300 字符');
    }
    if (values.cwd.trim().length > 1000) {
      errors.push('工作目录最长 1000 字符');
    }
    errors.push(...parseMcpKeyValueLinesWithIssues(values.env, 'Env').errors);
  }

  const timeoutRaw = values.timeoutMs.trim();
  if (timeoutRaw) {
    if (!/^\d+$/.test(timeoutRaw)) {
      errors.push('超时时间必须为整数毫秒');
    } else {
      const timeout = Number(timeoutRaw);
      if (!Number.isInteger(timeout) || timeout < 1_000 || timeout > 600_000) {
        errors.push('超时时间需在 1000–600000 毫秒之间');
      }
    }
  }

  const disabledTools = parseMcpDisabledToolsInput(values.disabledTools);
  if (disabledTools.length > 300) {
    errors.push('禁用工具最多 300 项');
  }
  if (disabledTools.some((tool) => tool.length > 160)) {
    errors.push('单个禁用工具名最长 160 字符');
  }
  return errors;
}

function isValidSource(value: unknown): value is 'system' | 'user' | 'plugin' {
  return value === 'system' || value === 'user' || value === 'plugin';
}

function isValidBuiltinKind(value: unknown): value is 'system' | 'virtual' | 'adapter' {
  return value === 'system' || value === 'virtual' || value === 'adapter';
}

const MCP_OAUTH_FIELDS = [
  { key: 'clientId', maxLength: 200 },
  { key: 'clientSecret', maxLength: 500 },
  { key: 'scope', maxLength: 500 },
  { key: 'redirectUri', maxLength: 1000 },
] as const;

function sanitizeMcpOAuthForPut(value: unknown): unknown {
  if (value === false) return false;
  const record = asRecord(value);
  if (!record) return undefined;
  const result: Record<string, string> = {};
  for (const field of MCP_OAUTH_FIELDS) {
    const rawValue = record[field.key];
    if (typeof rawValue !== 'string') continue;
    if (rawValue.length > field.maxLength) continue;
    if (field.key === 'redirectUri') {
      if (!isValidMcpServerUrl(rawValue)) continue;
    } else if (rawValue.trim().length === 0) {
      continue;
    }
    result[field.key] = rawValue;
  }
  return result;
}

/** 保留编辑时未触碰、但 strict schema 允许的既有字段，避免 PUT 丢数据。 */
function preserveExistingMcpFields(
  existing: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const preserved: Record<string, unknown> = {};
  if (!existing) return preserved;
  if (isValidSource(existing['source'])) {
    preserved['source'] = existing['source'];
  }
  if (typeof existing['builtin'] === 'boolean') {
    preserved['builtin'] = existing['builtin'];
  }
  if (isValidBuiltinKind(existing['builtinKind'])) {
    preserved['builtinKind'] = existing['builtinKind'];
  }
  if (typeof existing['required'] === 'boolean') {
    preserved['required'] = existing['required'];
  }
  const oauth = sanitizeMcpOAuthForPut(existing['oauth']);
  if (oauth !== undefined) {
    preserved['oauth'] = oauth;
  }
  return preserved;
}

function pickStrictMcpFields(record: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (!ALLOWED_MCP_SERVER_KEYS.has(key)) continue;
    const value = record[key];
    if (value === undefined) continue;
    result[key] = value;
  }
  return result;
}

export function buildMcpServerRecordFromForm(
  values: McpServerFormValues,
  existing?: Record<string, unknown>,
): Record<string, unknown> {
  const transport: McpTransport = values.transport === 'stdio' ? 'stdio' : 'sse';
  const existingId = existing && typeof existing['id'] === 'string' ? existing['id'].trim() : '';
  const record: Record<string, unknown> = {
    ...preserveExistingMcpFields(existing),
    id: values.id.trim() || existingId,
    name: values.name.trim(),
    transport,
    enabled: values.enabled,
  };

  if (transport === 'sse') {
    const url = values.url.trim();
    if (url) record['url'] = url;
    const headers = parseMcpKeyValueLines(values.headers);
    if (Object.keys(headers).length > 0) record['headers'] = headers;
  } else {
    const command = values.command.trim();
    if (command) record['command'] = command;
    const args = parseMcpArgsInput(values.args);
    if (args.length > 0) record['args'] = args;
    const cwd = values.cwd.trim();
    if (cwd) record['cwd'] = cwd;
    const env = parseMcpKeyValueLines(values.env);
    if (Object.keys(env).length > 0) record['env'] = env;
  }

  const disabledTools = parseMcpDisabledToolsInput(values.disabledTools);
  if (disabledTools.length > 0) {
    record['disabledTools'] = disabledTools;
  }
  const timeoutRaw = values.timeoutMs.trim();
  if (/^\d+$/.test(timeoutRaw)) {
    const timeout = Number(timeoutRaw);
    if (Number.isInteger(timeout)) {
      record['timeoutMs'] = timeout;
    }
  }
  return pickStrictMcpFields(record);
}

function copyTrimmedStringField(
  target: Record<string, unknown>,
  raw: Record<string, unknown>,
  key: string,
): void {
  const value = raw[key];
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (trimmed.length > 0) {
    target[key] = trimmed;
  }
}

function sanitizeStringMapForPut(value: unknown): Record<string, string> | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(record)) {
    if (typeof rawValue !== 'string') continue;
    const key = rawKey.trim();
    if (!key || key.length > 160 || rawValue.length > 2000) continue;
    result[key] = rawValue;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * 把单条记录清洗成网关 strict schema 可接受的形状：
 * - protected virtual/adapter builtin 只保留管理字段（端点由网关内置桥接提供）
 * - 普通用户记录只输出 schema 允许的键，剔除未知字段（如旧的 `type`）
 */
export function sanitizeMcpServerForPut(raw: Record<string, unknown>): Record<string, unknown> {
  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
  const nameRaw = typeof raw['name'] === 'string' ? raw['name'].trim() : '';
  const name = nameRaw || id;
  const protectedBuiltinKind =
    raw['builtinKind'] === 'adapter'
      ? 'adapter'
      : raw['builtinKind'] === 'virtual'
        ? 'virtual'
        : null;

  if (protectedBuiltinKind) {
    const source = isValidSource(raw['source']) ? raw['source'] : 'system';
    const rawDisabledTools = raw['disabledTools'];
    const disabledTools = normalizeStringList(rawDisabledTools);
    return {
      id,
      name,
      transport: 'stdio',
      builtin: true,
      builtinKind: protectedBuiltinKind,
      source,
      enabled: raw['enabled'] !== false,
      // 显式空数组对内置覆盖有语义（撤销内置默认禁用工具），必须保留。
      ...(Array.isArray(rawDisabledTools) ? { disabledTools } : {}),
    };
  }

  const result: Record<string, unknown> = {
    id,
    name,
    transport: normalizeTransport(raw),
  };
  if (typeof raw['enabled'] === 'boolean') {
    result['enabled'] = raw['enabled'];
  }
  copyTrimmedStringField(result, raw, 'url');
  copyTrimmedStringField(result, raw, 'command');
  copyTrimmedStringField(result, raw, 'cwd');
  if (Array.isArray(raw['args'])) {
    result['args'] = readStringArray(raw['args']);
  }
  const env = sanitizeStringMapForPut(raw['env']);
  if (env) result['env'] = env;
  const headers = sanitizeStringMapForPut(raw['headers']);
  if (headers) result['headers'] = headers;
  if (typeof raw['required'] === 'boolean') {
    result['required'] = raw['required'];
  }
  if (typeof raw['builtin'] === 'boolean') {
    result['builtin'] = raw['builtin'];
  }
  if (isValidBuiltinKind(raw['builtinKind'])) {
    result['builtinKind'] = raw['builtinKind'];
  }
  if (isValidSource(raw['source'])) {
    result['source'] = raw['source'];
  }
  if (Array.isArray(raw['disabledTools'])) {
    result['disabledTools'] = normalizeStringList(raw['disabledTools']);
  }
  if (typeof raw['timeoutMs'] === 'number' && Number.isFinite(raw['timeoutMs'])) {
    result['timeoutMs'] = raw['timeoutMs'];
  }
  const oauth = sanitizeMcpOAuthForPut(raw['oauth']);
  if (oauth !== undefined) {
    result['oauth'] = oauth;
  }
  return result;
}

/**
 * 构建 PUT /settings/mcp-servers 的 servers 数组。
 *
 * 网关 GET 返回的 `builtinServers` 是只读系统内置清单；如果把 `source: 'builtin'`
 * 的行一起 PUT 回去，就会被持久化成用户覆盖配置（与 Web 的 `toPersistedMcpServers`
 * 过滤规则一致）。同 id 的用户覆盖行（来自 `servers`）会保留。
 */
export function toMcpServersPutPayload(
  servers: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  const payload: Record<string, unknown>[] = [];
  for (const server of servers) {
    if (server['source'] === 'builtin') continue;
    payload.push(sanitizeMcpServerForPut(server));
  }
  return payload;
}

function validateStringMapForPut(value: unknown, label: string): string[] {
  const errors: string[] = [];
  const record = asRecord(value);
  if (!record) {
    return [`${label} 必须是对象`];
  }
  for (const [rawKey, entry] of Object.entries(record)) {
    const key = rawKey.trim();
    if (key.length === 0 || key.length > 160) {
      errors.push(`${label} 键名需为 1–160 字符`);
    }
    if (typeof entry !== 'string' || entry.length > 2000) {
      errors.push(`${label}[${rawKey}] 值必须是不超过 2000 字符的字符串`);
    }
  }
  return errors;
}

function validateMcpOAuthForPut(value: unknown): string[] {
  if (value === false) return [];
  const record = asRecord(value);
  if (!record) return ['oauth 必须为 false 或对象'];
  const allowed = new Set<string>(MCP_OAUTH_FIELDS.map((field) => field.key));
  const errors: string[] = [];
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      errors.push(`oauth 含未知字段 ${key}`);
      continue;
    }
    const entry = record[key];
    const field = MCP_OAUTH_FIELDS.find((candidate) => candidate.key === key);
    if (!field) continue;
    if (typeof entry !== 'string') {
      errors.push(`oauth.${key} 必须为字符串`);
      continue;
    }
    if (key === 'redirectUri') {
      if (!isValidMcpServerUrl(entry)) {
        errors.push('oauth.redirectUri 必须是合法 URL');
      }
    } else {
      const trimmed = entry.trim();
      if (trimmed.length === 0 || trimmed.length > field.maxLength) {
        errors.push(`oauth.${key} 长度需为 1–${field.maxLength}`);
      }
    }
  }
  return errors;
}

/**
 * 镜像网关 `mcpServersBodySchema` 的严格校验（供保存前防呆与单测断言）。
 * 返回空数组表示 payload 可以通过 GET/PUT 的 strict schema。
 */
export function validateMcpServersPutPayload(
  servers: readonly Record<string, unknown>[],
): string[] {
  const errors: string[] = [];
  if (servers.length > 100) {
    errors.push('servers 最多 100 项');
  }
  servers.forEach((record, index) => {
    const prefix = `servers[${index}]`;
    for (const key of Object.keys(record)) {
      if (!ALLOWED_MCP_SERVER_KEYS.has(key)) {
        errors.push(`${prefix}.${key} 不是允许的字段`);
      }
    }
    const id = record['id'];
    if (typeof id !== 'string' || id.trim().length === 0 || id.trim().length > 100) {
      errors.push(`${prefix}.id 需为 1–100 字符`);
    }
    const name = record['name'];
    if (typeof name !== 'string' || name.trim().length === 0 || name.trim().length > 120) {
      errors.push(`${prefix}.name 需为 1–120 字符`);
    }
    const transport = record['transport'];
    const type = record['type'];
    if (transport !== undefined && transport !== 'sse' && transport !== 'stdio') {
      errors.push(`${prefix}.transport 必须为 sse 或 stdio`);
    }
    if (type !== undefined && type !== 'sse' && type !== 'stdio') {
      errors.push(`${prefix}.type 必须为 sse 或 stdio`);
    }
    const url = record['url'];
    if (url !== undefined) {
      if (
        typeof url !== 'string' ||
        url.trim().length === 0 ||
        url.trim().length > 2000 ||
        !isValidMcpServerUrl(url)
      ) {
        errors.push(`${prefix}.url 必须是合法的 HTTP(S) URL（最长 2000 字符）`);
      }
    }
    const command = record['command'];
    if (command !== undefined) {
      if (
        typeof command !== 'string' ||
        command.trim().length === 0 ||
        command.trim().length > 300
      ) {
        errors.push(`${prefix}.command 需为 1–300 字符`);
      }
    }
    const args = record['args'];
    if (args !== undefined) {
      if (!Array.isArray(args)) {
        errors.push(`${prefix}.args 必须是数组`);
      } else {
        if (args.length > 80) errors.push(`${prefix}.args 最多 80 项`);
        if (args.some((entry) => typeof entry !== 'string' || entry.length > 300)) {
          errors.push(`${prefix}.args 每项必须是不超过 300 字符的字符串`);
        }
      }
    }
    const cwd = record['cwd'];
    if (cwd !== undefined) {
      if (typeof cwd !== 'string' || cwd.trim().length === 0 || cwd.trim().length > 1000) {
        errors.push(`${prefix}.cwd 需为 1–1000 字符`);
      }
    }
    if (record['env'] !== undefined) {
      errors.push(...validateStringMapForPut(record['env'], `${prefix}.env`));
    }
    if (record['headers'] !== undefined) {
      errors.push(...validateStringMapForPut(record['headers'], `${prefix}.headers`));
    }
    for (const key of ['required', 'builtin', 'enabled'] as const) {
      if (record[key] !== undefined && typeof record[key] !== 'boolean') {
        errors.push(`${prefix}.${key} 必须是布尔值`);
      }
    }
    if (record['builtinKind'] !== undefined && !isValidBuiltinKind(record['builtinKind'])) {
      errors.push(`${prefix}.builtinKind 必须为 system / virtual / adapter`);
    }
    if (record['source'] !== undefined && !isValidSource(record['source'])) {
      errors.push(`${prefix}.source 必须为 system / user / plugin`);
    }
    const disabledTools = record['disabledTools'];
    if (disabledTools !== undefined) {
      if (!Array.isArray(disabledTools)) {
        errors.push(`${prefix}.disabledTools 必须是数组`);
      } else {
        if (disabledTools.length > 300) {
          errors.push(`${prefix}.disabledTools 最多 300 项`);
        }
        if (
          disabledTools.some(
            (entry) =>
              typeof entry !== 'string' || entry.trim().length === 0 || entry.trim().length > 160,
          )
        ) {
          errors.push(`${prefix}.disabledTools 每项需为 1–160 字符`);
        }
      }
    }
    const timeoutMs = record['timeoutMs'];
    if (timeoutMs !== undefined) {
      if (
        typeof timeoutMs !== 'number' ||
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 1_000 ||
        timeoutMs > 600_000
      ) {
        errors.push(`${prefix}.timeoutMs 需为 1000–600000 的整数`);
      }
    }
    if (record['oauth'] !== undefined) {
      errors.push(...validateMcpOAuthForPut(record['oauth']));
    }

    const resolvedTransport = transport ?? type ?? 'sse';
    const enabled = record['enabled'] ?? true;
    const protectedBuiltin =
      record['builtinKind'] === 'virtual' || record['builtinKind'] === 'adapter';
    if (enabled !== false && !protectedBuiltin) {
      if (
        resolvedTransport === 'sse' &&
        !(typeof record['url'] === 'string' && record['url'].trim().length > 0)
      ) {
        errors.push(`${prefix}: 启用 SSE 服务时必须提供 url`);
      }
      if (
        resolvedTransport === 'stdio' &&
        !(typeof record['command'] === 'string' && record['command'].trim().length > 0)
      ) {
        errors.push(`${prefix}: 启用 stdio 服务时必须提供 command`);
      }
    }
  });
  return errors;
}

// ── 连接状态 / 重试 ──────────────────────────────────────────────────────

function normalizeConnectionStatus(value: unknown): McpConnectionStatus {
  if (
    value === 'connected' ||
    value === 'connecting' ||
    value === 'disconnected' ||
    value === 'disabled' ||
    value === 'error'
  ) {
    return value;
  }
  return 'disconnected';
}

export function parseMcpStatusPayload(payload: unknown): McpServerStatusEntry[] {
  const root = asRecord(payload);
  if (!root) return [];
  const entries: McpServerStatusEntry[] = [];
  for (const raw of toRecordList(root['servers'])) {
    const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
    if (!id) continue;
    const rawName = typeof raw['name'] === 'string' ? raw['name'].trim() : '';
    const tools = raw['tools'];
    const toolCountRaw = raw['toolCount'];
    const toolCount =
      typeof toolCountRaw === 'number' && Number.isFinite(toolCountRaw) && toolCountRaw >= 0
        ? Math.floor(toolCountRaw)
        : Array.isArray(tools)
          ? tools.length
          : 0;
    const errorRaw = raw['error'];
    const typeRaw = raw['type'];
    const transportRaw = raw['transport'];
    entries.push({
      id,
      name: rawName || id,
      status: normalizeConnectionStatus(raw['status']),
      enabled: raw['enabled'] !== false,
      builtin: raw['builtin'] === true,
      toolCount,
      disabledTools: normalizeStringList(raw['disabledTools']),
      error: typeof errorRaw === 'string' && errorRaw.trim().length > 0 ? errorRaw.trim() : null,
      type:
        typeof typeRaw === 'string'
          ? typeRaw
          : typeof transportRaw === 'string'
            ? transportRaw
            : '',
    });
  }
  return entries;
}

export function parseMcpRetryResult(payload: unknown, fallbackServerId = ''): McpRetryResult {
  const root = asRecord(payload);
  if (!root) {
    return {
      serverId: fallbackServerId,
      serverName: fallbackServerId,
      status: 'error',
      toolCount: 0,
      durationMs: 0,
      error: '网关返回了无效的重试结果',
    };
  }
  const statusRaw = root['status'];
  const status: McpRetryResult['status'] =
    statusRaw === 'connected' ? 'connected' : statusRaw === 'disabled' ? 'disabled' : 'error';
  const serverIdRaw = root['serverId'];
  const serverId =
    typeof serverIdRaw === 'string' && serverIdRaw.trim().length > 0
      ? serverIdRaw.trim()
      : fallbackServerId;
  const serverNameRaw = root['serverName'];
  const serverName =
    typeof serverNameRaw === 'string' && serverNameRaw.trim().length > 0
      ? serverNameRaw.trim()
      : serverId;
  const toolCountRaw = root['toolCount'];
  const durationRaw = root['durationMs'];
  const errorRaw = root['error'];
  let error: string | null =
    typeof errorRaw === 'string' && errorRaw.trim().length > 0 ? errorRaw.trim() : null;
  if (status === 'error' && !error && statusRaw !== 'error') {
    error = '网关返回了未知的连接状态';
  }
  return {
    serverId,
    serverName,
    status,
    toolCount:
      typeof toolCountRaw === 'number' && Number.isFinite(toolCountRaw) && toolCountRaw >= 0
        ? Math.floor(toolCountRaw)
        : 0,
    durationMs:
      typeof durationRaw === 'number' && Number.isFinite(durationRaw) && durationRaw >= 0
        ? durationRaw
        : 0,
    error,
  };
}

export function formatMcpRetryOutcome(result: McpRetryResult): string {
  if (result.status === 'connected') {
    return `连接成功：${result.toolCount} 个工具（${result.durationMs}ms）`;
  }
  if (result.status === 'disabled') {
    return '服务已禁用，启用后再重试';
  }
  return `连接失败：${result.error ?? '未知错误'}`;
}

export async function fetchMcpServersFromGateway(
  gatewayUrl: string,
  token: string,
): Promise<McpGatewayPayload> {
  const payload = await createSettingsClient(gatewayUrl).listMcpServers(token);
  return parseMcpServersPayload(payload);
}

export async function saveMcpServersToGateway(input: {
  gatewayUrl: string;
  token: string;
  servers: Record<string, unknown>[];
}): Promise<void> {
  const servers = toMcpServersPutPayload(input.servers);
  const errors = validateMcpServersPutPayload(servers);
  if (errors.length > 0) {
    throw new Error(`MCP 服务配置校验失败：${errors[0] ?? '未知错误'}`);
  }
  await createSettingsClient(input.gatewayUrl).putMcpServers(input.token, {
    servers,
  });
}

export async function fetchMcpStatusFromGateway(
  gatewayUrl: string,
  token: string,
): Promise<McpServerStatusEntry[]> {
  const payload = await createSettingsClient(gatewayUrl).getMcpStatus(token, {
    includeTools: true,
  });
  return parseMcpStatusPayload(payload);
}

export async function retryMcpServerOnGateway(
  gatewayUrl: string,
  token: string,
  serverId: string,
): Promise<McpRetryResult> {
  const payload = await createSettingsClient(gatewayUrl).retryMcpServer(token, serverId);
  return parseMcpRetryResult(payload, serverId);
}
