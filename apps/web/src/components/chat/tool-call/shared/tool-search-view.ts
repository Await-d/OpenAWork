/**
 * `tool_search`（折叠工具检索）的结果视图。
 *
 * 网关只有两种输出（`tools/sandbox/handlers/session.ts` 的 `handleToolSearchTool`）：
 *
 * - **命中**：`JSON.stringify({ tools: [{ name, description, parameters }] })`。
 *   `parameters` 是完整 JSON Schema，落到 `StructuredOutputPreview` 会变成
 *   「1 个字段 · tools | N 项」加一坨嵌套对象——用户看不到「搜到了哪些工具」。
 * - **未命中**：一行英文 `No folded tool matched "<query>". Try a broader keyword (e.g. …)`。
 *   那是**模型可见**文案，原样铺给用户等于把内部术语和英文提示直接怼到脸上。
 *
 * 所以这里把两种形态都解析成可扫读的视图：命中的是「工具清单 + 参数签名」，
 * 未命中的是「没搜到 + 换个更宽泛的关键词」。
 */

/** 一个参数的展示形态（顺序与 schema 里 `properties` 一致）。 */
export interface ToolSearchParameter {
  name: string;
  /** 类型标签（`string` / `"a"|"b"` / `string|number` …）。 */
  type: string;
  required: boolean;
}

/** 一条命中的折叠工具。 */
export interface ToolSearchHit {
  name: string;
  description?: string;
  /** 参数列表（含必填标记），渲染成 `(a: string, b?: number)`。 */
  parameters: ToolSearchParameter[];
  /**
   * 顶级 `anyOf` 的「必填其一」组（`symbol | file`、`a+b | c`）。
   *
   * 与网关 `renderToolSignature` 同口径：这类工具（如 `codegraph_node`）没有必填
   * 字段但必须至少给一组，漏掉提示会让模型空参调用。
   */
  requiredAlternatives?: string;
}

export type ToolSearchView =
  | { kind: 'matches'; tools: ToolSearchHit[] }
  | { kind: 'empty'; query?: string; suggestions: string[] };

/** 枚举值最多展示几个（与网关目录签名一致）。 */
const ENUM_PREVIEW_LIMIT = 4;

const NO_MATCH_PATTERN = /^No folded tool matched\s+"([^"]*)"/;
const SUGGESTION_PATTERN = /\(e\.g\.[,\s]*([^)]*)\)/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * JSON Schema 叶子 → 类型标签。
 *
 * 与网关 `renderToolSignature` 的 `jsonSchemaTypeLabel` 保持同一口径，否则同一份
 * schema 会在「系统提示目录」和「前端卡片」里显示成两种签名。
 */
function schemaTypeLabel(schema: unknown): string {
  const record = asRecord(schema);
  if (!record) return 'unknown';

  const enumValues = Array.isArray(record['enum']) ? record['enum'] : null;
  if (enumValues && enumValues.length > 0) {
    const shown = enumValues.slice(0, ENUM_PREVIEW_LIMIT).map((value) => JSON.stringify(value));
    return enumValues.length > ENUM_PREVIEW_LIMIT ? `${shown.join('|')}|…` : shown.join('|');
  }

  const anyOf = Array.isArray(record['anyOf']) ? record['anyOf'] : null;
  if (anyOf && anyOf.length > 0) {
    const labels = [
      ...new Set(
        anyOf
          .map((entry) => asRecord(entry)?.['type'])
          .filter((value): value is string => typeof value === 'string'),
      ),
    ];
    if (labels.length > 0) return labels.join('|');
  }

  const type = record['type'];
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) {
    const labels = type.filter((value): value is string => typeof value === 'string');
    if (labels.length > 0) return labels.join('|');
  }
  return 'unknown';
}

/** 顶级 `anyOf` 的 required 组：`symbol | file`、`a+b | c`。 */
function requiredAlternativesOf(parameters: Record<string, unknown> | null): string | undefined {
  const anyOf = parameters && Array.isArray(parameters['anyOf']) ? parameters['anyOf'] : null;
  if (!anyOf || anyOf.length === 0) return undefined;
  const groups = anyOf
    .map((entry) => asRecord(entry)?.['required'])
    .filter((value): value is unknown[] => Array.isArray(value))
    .map((group) =>
      group.filter((item): item is string => typeof item === 'string' && item.length > 0),
    )
    .filter((group) => group.length > 0)
    .map((group) => group.join('+'));
  return groups.length > 0 ? groups.join(' | ') : undefined;
}

function toParameters(schema: unknown): ToolSearchParameter[] {
  const record = asRecord(schema);
  const properties = record ? asRecord(record['properties']) : null;
  if (!properties) return [];
  const required = new Set(
    record && Array.isArray(record['required'])
      ? (record['required'] as unknown[]).filter(
          (value): value is string => typeof value === 'string',
        )
      : [],
  );
  return Object.entries(properties).map(([name, value]) => ({
    name,
    type: schemaTypeLabel(value),
    required: required.has(name),
  }));
}

function toHit(value: unknown): ToolSearchHit | null {
  const record = asRecord(value);
  if (!record) return null;
  const name = record['name'];
  if (typeof name !== 'string' || name.trim().length === 0) return null;

  const description = record['description'];
  const alternatives = requiredAlternativesOf(asRecord(record['parameters']));
  return {
    name: name.trim(),
    ...(typeof description === 'string' && description.trim().length > 0
      ? { description: description.trim() }
      : {}),
    parameters: toParameters(record['parameters']),
    ...(alternatives ? { requiredAlternatives: alternatives } : {}),
  };
}

/** `"lsp", "session", "mcp"` → `['lsp', 'session', 'mcp']`（去引号 / 去空项）。 */
function parseSuggestions(text: string): string[] {
  return text
    .split(',')
    .map((item) =>
      item
        .trim()
        .replace(/^["'`]|["'`]$/g, '')
        .trim(),
    )
    .filter((item) => item.length > 0);
}

/**
 * 解析 `tool_search` 的输出。认不出形状时返回 `null`，调用方回退到通用文本渲染
 * （例如网关报错、参数校验失败的提示），不要凭空造一个空态。
 */
export function parseToolSearchOutput(output: unknown): ToolSearchView | null {
  const record = asRecord(output);
  if (record) {
    const rawTools = record['tools'];
    if (!Array.isArray(rawTools)) return null;
    const tools = rawTools.map(toHit).filter((hit): hit is ToolSearchHit => hit !== null);
    // `{ tools: [] }` 在网关侧不会出现（空结果走文本分支），但存储层改写 / 旧快照
    // 仍可能给出空数组——此时按「没搜到」处理比渲染一张空卡片诚实。
    if (tools.length === 0) return { kind: 'empty', suggestions: [] };
    return { kind: 'matches', tools };
  }

  if (typeof output !== 'string') return null;
  const text = output.trim();
  const matched = NO_MATCH_PATTERN.exec(text);
  if (!matched) return null;

  const query = matched[1]?.trim();
  const suggestions = SUGGESTION_PATTERN.exec(text);
  return {
    kind: 'empty',
    ...(query && query.length > 0 ? { query } : {}),
    suggestions: suggestions?.[1] ? parseSuggestions(suggestions[1]) : [],
  };
}

/** 参数列表 → `(a: string, b?: number)`；无参数时给 `()`。 */
export function renderParameterSignature(parameters: readonly ToolSearchParameter[]): string {
  if (parameters.length === 0) return '()';
  const parts = parameters.map(
    (parameter) => `${parameter.name}${parameter.required ? '' : '?'}: ${parameter.type}`,
  );
  return `(${parts.join(', ')})`;
}
