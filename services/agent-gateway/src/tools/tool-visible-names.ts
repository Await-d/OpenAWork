/**
 * 工具「规范名 ↔ 模型可见名」的**唯一来源**。
 *
 * 为什么需要单独一层：网关内部一律用**规范名**（`TOOL_WHITELIST` / 权限类别 /
 * 派发链 / 审计日志），而模型看到并写出来的是**可见名**。两者在少数工具上不同
 * （Claude-first 风格的大小写重命名），于是任何「按名字判定」的逻辑都必须先归一，
 * 否则会得到一个非常隐蔽的失败形态：
 *
 * - `run_code` 的 `CODE_RUN_DISALLOWED` 只登记了 `question`，而模型在代码里写的是
 *   `tools.AskUserQuestion(...)` —— `Set.has('AskUserQuestion')` 返回 false，
 *   禁止**静默失效**，那次调用会真的派发出去。
 * - 反过来，白名单只登记规范名，`whitelist.has('AskUserQuestion')` 也是 false；
 *   两条判据都「看起来在检查」，实际都没命中。
 *
 * 所以：**按名字判定的地方一律走 `getCanonicalToolName` 归一，不要直接比字面量**。
 * 新增 override 时只改这一张表，所有消费方自动生效。
 *
 * 历史：`call_omo_agent: 'Agent'` 曾在这里，该入口已从模型可见面移除
 * （261102 T-22），不再登记。
 */

/** 规范名 → 模型可见名。表里没有的条目两侧同名（恒等）。 */
export const TOOL_VISIBLE_NAME_OVERRIDES: Readonly<Record<string, string>> = {
  skill: 'Skill',
  question: 'AskUserQuestion',
};

/** 反向表（可见名 → 规范名）。由 `TOOL_VISIBLE_NAME_OVERRIDES` 派生，不单独维护。 */
const CANONICAL_NAME_BY_VISIBLE: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(TOOL_VISIBLE_NAME_OVERRIDES).map(([canonical, visible]) => [visible, canonical]),
);

/** 规范名 → 模型可见名；不在表内的名字恒等返回。 */
export function getVisibleToolName(toolName: string): string {
  return TOOL_VISIBLE_NAME_OVERRIDES[toolName] ?? toolName;
}

/**
 * 模型可见名 → 规范名；不在表内的名字恒等返回。
 *
 * 恒等返回是有意的：绝大多数工具两侧同名，未知名字交给下游的白名单 / 权限阶梯去拒绝，
 * 这一层只负责「把已知的 override 折回去」，不做猜测性改写。
 */
export function getCanonicalToolName(visibleName: string): string {
  return CANONICAL_NAME_BY_VISIBLE[visibleName] ?? visibleName;
}
