import type { JsonSchema, LLMRequest } from '../../schema/index.js';
import { ToolDefinition } from '../../schema/index.js';
import { isRecord } from '../../utils/record.js';
import { GeminiToolSchema } from './gemini-tool-schema.js';

const removeNullSchemas = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(removeNullSchemas);
  if (!isRecord(value)) return value;
  const fields = Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'anyOf')
      .map(([key, field]) => [key, removeNullSchemas(field)]),
  );
  if (!Array.isArray(value.anyOf)) return fields;
  const variants = value.anyOf
    .filter((variant) => !isRecord(variant) || variant.type !== 'null')
    .map(removeNullSchemas);
  if (variants.length === 1 && isRecord(variants[0])) return { ...fields, ...variants[0] };
  return { ...fields, anyOf: variants };
};

const tupleItemsSchema = (items: ReadonlyArray<unknown>) => {
  const projected = items.map(moonshotNode);
  if (projected.length === 0) return {};
  if (projected.length === 1) return projected[0];
  return { anyOf: projected };
};

const moonshotNode = (schema: unknown): unknown => {
  if (Array.isArray(schema)) return schema.map(moonshotNode);
  if (!isRecord(schema)) return schema;
  if (typeof schema.$ref === 'string') return { $ref: schema.$ref };
  return Object.fromEntries(
    Object.entries(schema).flatMap(([key, value]) => {
      if (key === 'items' && Array.isArray(value)) return [[key, tupleItemsSchema(value)]];
      if (key === 'prefixItems') {
        if ('items' in schema) return [];
        return [['items', tupleItemsSchema(Array.isArray(value) ? value : [])]];
      }
      if (key === 'unevaluatedItems') return [];
      return [[key, moonshotNode(value)]];
    }),
  );
};

const moonshot = (schema: JsonSchema): JsonSchema => {
  const projected = moonshotNode(schema);
  return isRecord(projected) ? projected : {};
};

/**
 * 根级 `anyOf` 在 OpenAI 兼容端点上的摊平。
 *
 * 两类 `anyOf` 必须区别对待，混为一谈会把工具的参数表整个清空：
 *
 * - **分支声明属性**（判别联合）：把分支属性并进根，分支优先于根。
 * - **分支只声明 `required`**（「必填其一」形态，如 `write` 的
 *   `path | filePath`、`look_at` 的 `file_path | image_data`）：分支里
 *   **没有** `properties`，用分支并集覆盖根属性表的结果就是 `properties: {}`
 *   —— 模型于是完全看不到参数名，只能凭上下文猜。
 *
 * 后者是真实缺陷的成因：`write` 的可见 schema 变成
 * `{properties: {}, required: ['content']}`，模型据此只传 `content`，运行期
 * 才报 `Either path or filePath is required`；`look_at` 更彻底——它的两个
 * 二选一参数都没声明，等于不可调用。
 *
 * 因此只在分支真的带属性时才覆盖；否则保留根属性表、仅丢弃 `anyOf`
 * （「必填其一」由运行时校验兜底，字段 description 已写明互斥关系）。
 */
const openAI = (schema: JsonSchema): JsonSchema => {
  const variants = Array.isArray(schema.anyOf) ? schema.anyOf.filter(isRecord) : [];
  const rootProperties: Record<string, unknown> = isRecord(schema.properties)
    ? schema.properties
    : {};
  const variantProperties = variants.reduce<Record<string, unknown>>(
    (properties, variant) => ({
      ...(isRecord(variant.properties) ? variant.properties : {}),
      ...properties,
    }),
    {},
  );
  const flattened =
    variants.length === 0
      ? { ...schema, type: 'object' }
      : {
          ...Object.fromEntries(Object.entries(schema).filter(([key]) => key !== 'anyOf')),
          type: 'object',
          // 根属性作基底、分支属性覆盖：分支更具体，但根属性一个都不能丢。
          properties: { ...rootProperties, ...variantProperties },
          additionalProperties: false,
        };
  const normalized = removeNullSchemas(flattened);
  return isRecord(normalized) ? normalized : { type: 'object' };
};

const gemini = (schema: JsonSchema): JsonSchema => GeminiToolSchema.convert(schema) ?? {};

// 工具入参永远是 JSON object，多数上游会拒绝根节点未声明 `type: "object"` 的 schema
// （`{}`、裸 `properties`）。有了对象根之后，Effect 的空结构体标记
// `{ not: { type: "null" } }` 与旧版本留下的 `anyOf` 都成了冗余，一并丢弃，
// 让根节点是一个干净的 object schema。
const objectRoot = (schema: JsonSchema): JsonSchema => {
  if (
    (schema.type === undefined || schema.type === 'object') &&
    isRecord(schema.not) &&
    schema.not.type === 'null' &&
    Object.keys(schema.not).length === 1
  )
    return {
      type: 'object',
      ...Object.fromEntries(Object.entries(schema).filter(([key]) => key !== 'not')),
    };
  if (schema.type !== undefined) return schema;
  if (
    Array.isArray(schema.anyOf) &&
    schema.anyOf.some(
      (branch) => isRecord(branch) && branch.type === 'object' && Object.keys(branch).length === 1,
    )
  )
    return {
      type: 'object',
      ...Object.fromEntries(Object.entries(schema).filter(([key]) => key !== 'anyOf')),
    };
  return { type: 'object', ...schema };
};

// 模型名 → 工具 schema 规则族的启发式（对齐上游 `MODEL_NAMES`）。经网关或
// OpenAI 兼容端点访问的模型，与直连该家族时得到同样的处理。
const MODEL_NAMES = [
  [/gemini/i, 'gemini'],
  [/kimi/i, 'moonshot'],
] as const;

/**
 * 单个工具入参的投影：先落地对象根，再按规则族转换。
 *
 * 规则来源优先级（对齐上游）：显式 `compatibility.toolSchema` > 路由声明的
 * `sanitizer` > 模型名启发式。本地额外保留 `ModelToolSchemaCompatibility` 的
 * 两参调用形态给既有协议使用，故这里收窄为按模型解析。
 */
const modelCompatibility = (schema: JsonSchema, model: LLMRequest['model']): JsonSchema => {
  const root = objectRoot(schema);
  switch (
    model.compatibility?.toolSchema ??
    model.route.sanitizer ??
    MODEL_NAMES.find(([name]) => name.test(model.id))?.[1]
  ) {
    case 'gemini':
      return gemini(root);
    case 'moonshot':
      return moonshot(root);
    case undefined:
      return root;
  }
};

/**
 * 请求级工具投影（对齐上游 `ToolSchemaProjection.tools`）：在协议构造 body
 * **之前**统一应用一次，避免同一份 schema 被逐协议重复转换。
 */
export const tools = (
  entries: ReadonlyArray<ToolDefinition>,
  model: LLMRequest['model'],
): ReadonlyArray<ToolDefinition> =>
  entries.map((tool) =>
    ToolDefinition.make({ ...tool, inputSchema: modelCompatibility(tool.inputSchema, model) }),
  );

export const ToolSchemaProjection = {
  gemini,
  moonshot,
  openAI,
  modelCompatibility,
  tools,
} as const;
