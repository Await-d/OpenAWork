/**
 * 工具名匹配器。
 *
 * 语义（刻意保持极简，只覆盖用户真正会写的三种写法）：
 *   - `undefined` / 空串 / 纯空白 / `*` → 匹配全部工具；
 *   - 以 `*` 结尾 → 前缀匹配（`mcp__github__*`、`bash*`）；
 *   - 含 `|` → 按 `|` 拆成多项，任一项命中即算命中（Cursor / Claude Code 的既有写法）；
 *   - 其余 → 精确匹配（大小写敏感，工具名本身就是小写 snake_case）。
 *
 * **不做正则**：参考实现把「非简单形式」当正则编译，但正则的失败方向是「一条写错的花括号
 * 让整个 hook 静默不生效」，而这里的用户是写 shell 脚本的人，不是写正则的人。需要复杂匹配
 * 时应当写在 hook 脚本里——它拿得到 `toolName`。
 */

/** `*` 后缀之外还允许 `|` 分隔的多项写法。 */
const ALTERNATION_SEPARATOR = '|';

function matchesSinglePattern(pattern: string, toolName: string): boolean {
  if (pattern.endsWith('*')) {
    return toolName.startsWith(pattern.slice(0, -1));
  }
  return pattern === toolName;
}

/**
 * `pattern` 是否命中 `toolName`。
 *
 * `undefined` / 空串 = 匹配全部（hook 不写 matcher 就是「所有工具都跑」）。
 */
export function matchesToolPattern(pattern: string | undefined, toolName: string): boolean {
  if (pattern === undefined) return true;
  const trimmed = pattern.trim();
  if (trimmed === '' || trimmed === '*') return true;

  const terms = trimmed
    .split(ALTERNATION_SEPARATOR)
    .map((term) => term.trim())
    .filter((term) => term !== '');
  // 全是空项（例如 `"||"`）时按「没有可用模式」处理：**不匹配任何工具**。
  // 反过来（放行全部）会让一个写错的 matcher 变成「对所有工具都执行」，方向更危险。
  if (terms.length === 0) return false;

  return terms.some((term) => matchesSinglePattern(term, toolName));
}
