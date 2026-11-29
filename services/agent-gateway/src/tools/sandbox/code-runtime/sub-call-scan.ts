/**
 * 从 `run_code` 的源码里静态提取可能被调用的子工具名。
 *
 * 只服务两个目的：审批弹窗的信息量、以及"这段代码有没有副作用"的粗判。
 * **它不是安全边界**：动态拼出来的工具名扫不到，因此扫不到 ≠ 不会调用。
 * 一旦将来用它做"一次审批覆盖子调用"，未命中的调用必须回到逐次审批（fail-closed）。
 */

export interface CodeSubCallScan {
  /** 静态可见的子工具名（去重、升序）。不含 `call` 这个入口方法名本身。 */
  readonly names: readonly string[];
  /** 存在无法静态确定的调用（tools[…] 或 tools.call(非字面量)）。 */
  readonly hasDynamic: boolean;
}

/** `tools.read(…)` 形态。 */
const MEMBER_CALL = /\btools\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
/** `tools.call('read', …)` 形态。 */
const LITERAL_CALL = /\btools\s*\.\s*call\s*\(\s*['"]([^'"]+)['"]/g;
/** 计算成员访问：`tools[name]`。 */
const DYNAMIC_INDEX = /\btools\s*\[/;
/** 首参不是字符串字面量：`tools.call(\n  name`、`tools.call()` 都算动态（保守）。 */
const DYNAMIC_CALL_ARG = /\btools\s*\.\s*call\s*\(\s*(?!['"])/;

export function scanCodeSubCalls(code: string): CodeSubCallScan {
  const names = new Set<string>();

  for (const match of code.matchAll(MEMBER_CALL)) {
    const name = match[1];
    // `tools.call(…)` 会被 MEMBER_CALL 抓成 `call`，入口方法名本身不是子工具。
    if (name !== undefined && name !== 'call') {
      names.add(name);
    }
  }

  for (const match of code.matchAll(LITERAL_CALL)) {
    const name = match[1];
    if (name !== undefined && name.length > 0) {
      names.add(name);
    }
  }

  return {
    names: [...names].sort((left, right) => left.localeCompare(right)),
    hasDynamic: DYNAMIC_INDEX.test(code) || DYNAMIC_CALL_ARG.test(code),
  };
}
