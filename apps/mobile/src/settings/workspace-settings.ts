/**
 * 工作区设置分区的纯逻辑：文件过滤规则编辑框与网关数组之间的转换。
 */

/**
 * 解析文件过滤规则编辑框：接受换行或逗号分隔，逐项 trim、去重并丢弃空项。
 * 保序返回，空输入得到空数组。
 */
export function parseFilePatternsInput(input: string): string[] {
  const seen = new Set<string>();
  const patterns: string[] = [];
  for (const rawPart of input.split(/[\n,]+/)) {
    const trimmed = rawPart.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    patterns.push(trimmed);
  }
  return patterns;
}

/** 把当前规则格式化为编辑框初始文本（每行一条）。 */
export function formatFilePatternsForEditing(patterns: readonly string[]): string {
  return patterns.join('\n');
}
