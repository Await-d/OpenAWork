/**
 * 命令里的 `${VAR}` 展开。
 *
 * 只在**执行前**对命令串做一次替换，取值来自 `process.env`（可被调用方覆盖，便于测试与
 * 未来注入 per-hook env）。
 *
 * 三条约定：
 *   1. **只处理 `${NAME}` 形式**，不处理裸 `$NAME`——裸形式与 shell 自身的变量语法重叠，
 *      在这里抢先替换会让 `$?` / `$1` / `${VAR:-default}` 这类本来该由 shell 求值的写法
 *      行为改变。
 *   2. **未设置的变量原样保留**（`${UNSET}` 仍是 `${UNSET}`）。这样展开是幂等的，并且把
 *      求值机会留给 shell（用户可能就是想让子 shell 去解析它）。参考实现同口径。
 *   3. 变量名限定 `[A-Za-z_][A-Za-z0-9_]*`——`${1}` / `${VAR:-x}` 不匹配，保持原样。
 */

const BRACED_ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * 展开 `${VAR}`。
 *
 * @param input 原始命令串
 * @param env 取值来源，默认 `process.env`
 */
export function expandEnvVariables(
  input: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (!input.includes('${')) return input;
  return input.replace(BRACED_ENV_PATTERN, (match, name: string) => {
    const value = env[name];
    return value === undefined ? match : value;
  });
}

/** 列出命令里引用的变量名（去重、保序），供日志与排障使用。 */
export function listReferencedEnvVariables(input: string): string[] {
  const names: string[] = [];
  for (const match of input.matchAll(BRACED_ENV_PATTERN)) {
    const name = match[1];
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  return names;
}
