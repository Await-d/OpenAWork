/**
 * hunk 级归因：判断「当前文件里哪些行是 agent 写完之后被外部改的」。
 *
 * ## 为什么需要它
 *
 * 审查面板把「agent 改的」和「你在编辑器里改的」混在一起。`session_file_diffs` 的
 * `source_kind` 回答的是「这次改动**是怎么被记录的**」（工具结构化 diff / 会话快照 /
 * 工作区对账 / 手动回滚），而 `workspace_reconcile` 那一类能捕获**任何**磁盘变化——
 * 用户的手工编辑、`git checkout`、别的进程写文件全都落在里面。于是「这条 diff 该不该
 * 由我审」这个问题没有答案。
 *
 * ## 为什么不复用 `countLineChanges`
 *
 * `line-change-stats.ts` 刻意用**行内容多重集差异**（O(n)），因为它的判据只关心
 * 「加了几行、删了几行」，而位置对齐的双指针实现会把「顶部插入一行」报成
 * 「118 增 / 117 删」。归因的判据**恰恰是位置**——「哪一块是外部的」，所以这里必须做
 * 有序序列比对（LCS）。**两者口径不同，不要试图统一**：统一到多重集会让归因失去位置，
 * 统一到 LCS 会让 `additions/deletions` 虚高。
 *
 * ## 基线怎么取
 *
 * 基线 = 该文件**最后一条 agent 来源**的 `after` 全文。之后磁盘上的一切变化都归外部：
 * 若 agent 后来又改过这个文件，那「最后一条 agent 来源」已经前移到那次，逻辑自洽。
 *
 * ## 只归因「current 里存在的行」
 *
 * 返回的 hunk 是 **current 文本中的行区间**。因此在 `current` 里已经没有的行（agent 写的
 * 内容被外部整段删掉）标不出来，也不产出 hunk——审查面板展示的就是 current 内容，被删的
 * 行本就不在展示里。这是刻意的口径，不是遗漏。
 *
 * ## 不做归因的情形（宁可不标，不猜）
 *
 * - `no-agent-baseline`：没有 agent 基线，整份文件都不是 agent 写的，谈不上「外部改动」。
 * - `too-large`：LCS 表会吃掉内存，超出预算时如实返回，由调用方显示「无法归因」——
 *   标错的归因比不标更糟，用户会据此跳过本该审的改动。
 */

import { normalizeLineEndings, toComparableLines } from './line-change-stats.js';

/** 单个外部改动块。行号是 **current 文本里的 1 基闭区间**。 */
export interface ExternalHunk {
  startLine: number;
  endLine: number;
}

export type HunkAttribution =
  | { kind: 'attributed'; hunks: readonly ExternalHunk[] }
  | { kind: 'no-agent-baseline' }
  | { kind: 'too-large'; comparedLines: number };

/**
 * LCS 表单元预算（`(n+1) × (m+1)`）。
 *
 * 2000×2000 = 4M 单元，`Uint32Array` 约 16MB —— 单次归因的峰值。真实代码文件几乎不会
 * 触发；会触发的是压缩产物 / 生成代码，而那些文件本来也不适合做逐行归因。
 */
export const MAX_ATTRIBUTION_CELLS = 4_000_000;

function splitLines(text: string): string[] {
  // 与 `line-change-stats` 同一份切分口径：CRLF / LF 等价，末尾空行不算一行。
  return toComparableLines(normalizeLineEndings(text));
}

/** 把「未匹配的行下标」合成连续区间，并换算成 1 基行号。 */
function toHunks(matched: Uint8Array, offset: number): ExternalHunk[] {
  const hunks: ExternalHunk[] = [];
  let start = -1;
  for (let index = 0; index <= matched.length; index += 1) {
    const isExternal = index < matched.length && matched[index] === 0;
    if (isExternal && start < 0) {
      start = index;
      continue;
    }
    if (!isExternal && start >= 0) {
      hunks.push({ startLine: offset + start + 1, endLine: offset + index });
      start = -1;
    }
  }
  return hunks;
}

/**
 * 计算「当前文本里哪些行来自外部改动」。
 *
 * 纯函数、零 IO：调用方负责取基线全文（`listSessionFileDiffsWithText` 的最后一条 agent
 * 来源的 `after`）与当前磁盘内容。
 */
export function attributeExternalHunks(input: {
  /** 最后一条 agent 来源的 `after` 全文；`null` 表示该文件从未被 agent 写过。 */
  agentAfter: string | null;
  /** 当前磁盘内容。 */
  currentText: string;
}): HunkAttribution {
  if (input.agentAfter === null) {
    return { kind: 'no-agent-baseline' };
  }

  const baseline = splitLines(input.agentAfter);
  const current = splitLines(input.currentText);

  // 先裁掉公共前缀 / 后缀：真实场景下外部改动通常只有几行，裁完中间段往往为空或极短，
  // LCS 因此几乎不花钱。这一步也让「纯追加」与「纯删尾」退化到 O(n)。
  let prefix = 0;
  while (
    prefix < baseline.length &&
    prefix < current.length &&
    baseline[prefix] === current[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < baseline.length - prefix &&
    suffix < current.length - prefix &&
    baseline[baseline.length - 1 - suffix] === current[current.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const baseMid = baseline.slice(prefix, baseline.length - suffix);
  const curMid = current.slice(prefix, current.length - suffix);

  // 中间段没有新增行：外部只删了东西（或被删光了），current 里无可标记的行。
  if (curMid.length === 0) {
    return { kind: 'attributed', hunks: [] };
  }

  // 中间段没有基线行：这些都是外部新增的。
  if (baseMid.length === 0) {
    return {
      kind: 'attributed',
      hunks: [{ startLine: prefix + 1, endLine: prefix + curMid.length }],
    };
  }

  const cells = (baseMid.length + 1) * (curMid.length + 1);
  if (cells > MAX_ATTRIBUTION_CELLS) {
    return { kind: 'too-large', comparedLines: baseMid.length + curMid.length };
  }

  const width = curMid.length + 1;
  // dp[i][j] = LCS(baseMid[i:], curMid[j:])，用于回溯。
  const dp = new Uint32Array((baseMid.length + 1) * width);
  for (let i = baseMid.length - 1; i >= 0; i -= 1) {
    // `noUncheckedIndexedAccess` 把索引访问推成 `string | undefined` / `number | undefined`，
    // 而循环边界保证索引都在范围内 —— `?? ''` / `?? 0` 是不可达的兜底，只为让类型收敛。
    const baseLine = baseMid[i] ?? '';
    for (let j = curMid.length - 1; j >= 0; j -= 1) {
      dp[i * width + j] =
        baseLine === (curMid[j] ?? '')
          ? (dp[(i + 1) * width + (j + 1)] ?? 0) + 1
          : Math.max(dp[(i + 1) * width + j] ?? 0, dp[i * width + (j + 1)] ?? 0);
    }
  }

  // 回溯标记 current 中间段里「被 LCS 匹配上」的行；未匹配即外部引入 / 改写。
  const matched = new Uint8Array(curMid.length);
  let i = 0;
  let j = 0;
  while (i < baseMid.length && j < curMid.length) {
    if ((baseMid[i] ?? '') === (curMid[j] ?? '')) {
      matched[j] = 1;
      i += 1;
      j += 1;
    } else if ((dp[(i + 1) * width + j] ?? 0) >= (dp[i * width + (j + 1)] ?? 0)) {
      i += 1;
    } else {
      j += 1;
    }
  }

  return { kind: 'attributed', hunks: toHunks(matched, prefix) };
}
