/**
 * 团队失败原因的用户化展示（运行时 data 层纯函数）。
 *
 * 放在 runtime/data/ 供 tabs / conversation 两侧复用：失败 handoff 的原始 reason
 * 是 `planning-generation-failed: <原因>；需要用户介入` 这类内部串，任何面向用户
 * 的失败面板都应先还原成可读正文。
 */

const INTERNAL_CODE_PREFIX = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+(?::|：)\s*/u;
const INTERNAL_ACTION_SUFFIX = /[；;]\s*需要用户介入\s*$/u;

/**
 * 把内部错误串还原成面向用户的失败原因。
 *
 * 例如 `planning-generation-failed: 生成超时；需要用户介入` → `生成超时`：
 * 去掉内部错误码前缀与「需要用户介入」标记，保留可读正文；纯空白返回 null。
 */
export function humanizeTeamFailureReason(reason: string | null | undefined): string | null {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  const stripped = trimmed
    .replace(INTERNAL_CODE_PREFIX, '')
    .replace(INTERNAL_ACTION_SUFFIX, '')
    .trim();
  return stripped.length > 0 ? stripped : trimmed;
}
