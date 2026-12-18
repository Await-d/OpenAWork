export interface CompareDiffLine {
  kind: 'same' | 'added' | 'removed';
  text: string;
}

const MAX_DIFF_LINES = 400;

/**
 * 行级差异（用于对比卡片高亮相对第一个成功模型的差异）。超过上限返回 null，
 * 调用方退回纯文本展示，避免 O(n*m) 内存与 DOM 爆炸。
 */
export function diffCompareTextLines(base: string, target: string): CompareDiffLine[] | null {
  const left = base.split(/\r?\n/);
  const right = target.split(/\r?\n/);
  if (left.length > MAX_DIFF_LINES || right.length > MAX_DIFF_LINES) {
    return null;
  }
  const rows = left.length;
  const cols = right.length;
  const lcs: Uint16Array[] = Array.from({ length: rows + 1 }, () => new Uint16Array(cols + 1));
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      lcs[i]![j] =
        left[i] === right[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const result: CompareDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (left[i] === right[j]) {
      result.push({ kind: 'same', text: left[i]! });
      i += 1;
      j += 1;
    } else if ((lcs[i + 1]![j] ?? 0) >= (lcs[i]![j + 1] ?? 0)) {
      result.push({ kind: 'removed', text: left[i]! });
      i += 1;
    } else {
      result.push({ kind: 'added', text: right[j]! });
      j += 1;
    }
  }
  while (i < rows) {
    result.push({ kind: 'removed', text: left[i]! });
    i += 1;
  }
  while (j < cols) {
    result.push({ kind: 'added', text: right[j]! });
    j += 1;
  }
  return result;
}

export function compareCandidateKey(candidate: { providerId: string; modelId: string }): string {
  return `${candidate.providerId}::${candidate.modelId}`;
}
