import { parseSnapshotDiffRows, toUnifiedDisplayRows } from '@openAwork/shared-ui';

/**
 * 把「回滚某几个变更块」翻译成一份新的文件内容。
 *
 * 为什么在前端合成、而不是让网关按行号回滚：网关手里没有「用户看到的是哪一块」这个
 * 信息，它只有两版全文。而块是展示层的产物（`block:0` / `block:1`… 由
 * `toUnifiedDisplayRows` 按顺序编号），只有渲染方知道自己渲染了哪一块。合成完再交给
 * 网关写盘，网关只需校验「当前磁盘内容 == 我看到的那一版」，把并发漂移挡在写入之前。
 *
 * 返回 `null` 表示这些块不存在、或回滚后内容没有变化——调用方据此跳过请求，
 * 不要拿 `null` 去写文件（那会把整个文件清空）。
 */
export function buildRevertedFileContent(input: {
  readonly afterText: string;
  readonly beforeText: string;
  readonly blockIds: readonly string[];
}): string | null {
  if (input.blockIds.length === 0) {
    return null;
  }
  const targetIds = new Set(input.blockIds);
  const rows = parseSnapshotDiffRows(input.beforeText, input.afterText);
  // 必须与 `UnifiedCodeDiff` 走同一条编排路径，否则块编号对不上：
  // 展示层的 blockId 是这里算出来的顺序号，换个算法就会回滚到别处的改动。
  const displayRows = toUnifiedDisplayRows(rows);

  const lines: string[] = [];
  let reverted = false;

  for (const row of displayRows) {
    if (row.kind === 'hunk' || row.kind === 'empty') {
      continue;
    }
    const revertThisBlock = row.blockId !== undefined && targetIds.has(row.blockId);

    if (row.kind === 'removed') {
      // 被删除的行：只有回滚它所在的块时才回到新内容里。
      if (revertThisBlock) {
        lines.push(row.text);
        reverted = true;
      }
      continue;
    }

    if (row.kind === 'added') {
      // 新增的行：回滚即删除，其余原样保留。
      if (revertThisBlock) {
        reverted = true;
        continue;
      }
      lines.push(row.text);
      continue;
    }

    lines.push(row.text);
  }

  if (!reverted) {
    return null;
  }
  return lines.join('\n');
}
