/**
 * 被截断 JSON 对象的修复（**薄封装**）。
 *
 * 实现在 `@openAwork/shared` 的 `truncated-json.ts`——那里是唯一的一份，网关的
 * `/recovery` 瘦身与 `apps/web` 的卡片解析都引用它。
 *
 * 本文件只负责把「通用容器修复」收窄成「只接受对象」：`shared-ui` 的既有调用方
 * （`write` / `edit` / `patch` 的文件变更卡）拿到的必须是 `Record<string, unknown>`，
 * 不想要数组。收窄放在这里而不是让每个调用点各判一次，是因为判据只有一条
 * （`isPlainObject`），散开写必然有一处漏掉。
 *
 * 历史背景保留一句：这份逻辑曾经**只**存在于本包，`apps/web` 另有一份能力更弱的
 * 副本（不做候选回退、不补字符串内截断的引号）。两份漂移的表现是「同一段输出在
 * 文件变更卡与 PTC 卡片里修复结果不一样」，现已合并。
 */

import { parseJsonTolerant, repairTruncatedJson } from '@openAwork/shared';

export interface TolerantJsonObject {
  /** 截断点之前已完整收到的字段。 */
  readonly value: Record<string, unknown>;
  /**
   * 是否经过修复：true = 严格解析失败、结果由补闭合得到，因此尾部可能不完整
   * （也可能是源文本本身格式异常，如尾逗号——两种情况下调用方都应提示用户）。
   */
  readonly truncated: boolean;
}

/**
 * 解析（必要时修复）一个 JSON **对象**文本。
 *
 * 非 `{` 开头、顶层是数组、或修复后仍解析不出对象时返回 null——保持既有调用方的
 * 兜底语义（bash / grep 的裸文本绝不进入 JSON 解析）。
 */
export function parseJsonObjectTolerant(raw: string): TolerantJsonObject | null {
  const parsed = parseJsonTolerant(raw);
  if (parsed === null || !isPlainObject(parsed.value)) return null;
  return { value: parsed.value, truncated: parsed.truncated };
}

/** 只做修复（不先尝试严格解析）：无法恢复时返回 null。 */
export function repairTruncatedJsonObject(text: string): Record<string, unknown> | null {
  const repaired = repairTruncatedJson(text);
  return isPlainObject(repaired) ? repaired : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
