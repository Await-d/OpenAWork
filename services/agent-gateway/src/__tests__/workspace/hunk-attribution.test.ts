import { describe, expect, it } from 'vitest';

import {
  attributeExternalHunks,
  MAX_ATTRIBUTION_CELLS,
  type ExternalHunk,
} from '../../workspace/hunk-attribution.js';

/** 用 `\n` 拼行并补尾换行，模拟真实文件。 */
function joined(...lines: string[]): string {
  return `${lines.join('\n')}\n`;
}

function attributedHunks(agentAfter: string | null, currentText: string): readonly ExternalHunk[] {
  const result = attributeExternalHunks({ agentAfter, currentText });
  if (result.kind !== 'attributed') {
    throw new Error(`期望 attributed，实际 ${result.kind}`);
  }
  return result.hunks;
}

describe('attributeExternalHunks · 基本归因', () => {
  it('agent 写完后再没动过 → 没有外部块', () => {
    const text = joined('const a = 1;', 'const b = 2;', 'const c = 3;');

    expect(attributedHunks(text, text)).toEqual([]);
  });

  it('外部在尾部追加两行 → 只标那两行', () => {
    const hunks = attributedHunks(joined('a', 'b'), joined('a', 'b', 'x', 'y'));

    // 第 1-2 行仍是 agent 写的，外部新增落在第 3-4 行。
    expect(hunks).toEqual([{ startLine: 3, endLine: 4 }]);
  });

  it('外部在中间插入一行 → 行号要落在插入位置', () => {
    const hunks = attributedHunks(joined('a', 'b', 'c'), joined('a', 'x', 'b', 'c'));

    // 插入的是第 2 行；`a`（1）与 `b`/`c`（3/4）仍来自 agent。
    expect(hunks).toEqual([{ startLine: 2, endLine: 2 }]);
  });

  it('外部改写了中间一行 → 该行归外部，未动的行不标', () => {
    const hunks = attributedHunks(joined('a', 'b', 'c'), joined('a', 'B', 'c'));

    expect(hunks).toEqual([{ startLine: 2, endLine: 2 }]);
  });

  it('多个不连续的外部块 → 各自成段，不合并中间未改的行', () => {
    // current: a / X / c / d / Y —— X 与 Y 是外部改的，c、d 仍是 agent 写的。
    const hunks = attributedHunks(joined('a', 'b', 'c', 'd', 'e'), joined('a', 'X', 'c', 'd', 'Y'));

    expect(hunks).toEqual([
      { startLine: 2, endLine: 2 },
      { startLine: 5, endLine: 5 },
    ]);
  });

  it('外部把整个文件重写 → 整个 current 都是外部', () => {
    const hunks = attributedHunks(joined('a', 'b'), joined('x', 'y'));

    expect(hunks).toEqual([{ startLine: 1, endLine: 2 }]);
  });

  it('连续多行外部改动合并成一个块', () => {
    const hunks = attributedHunks(joined('a', 'b', 'c', 'd'), joined('a', 'X', 'Y', 'd'));

    expect(hunks).toEqual([{ startLine: 2, endLine: 3 }]);
  });
});

describe('attributeExternalHunks · 口径边界', () => {
  it('CRLF 与 LF 的差异不算外部改动（与 line-change-stats 同口径）', () => {
    // agent 写的是 LF，磁盘后来被外部编辑器整体转成 CRLF —— 内容没变。
    expect(attributedHunks('a\nb\nc\n', 'a\r\nb\r\nc\r\n')).toEqual([]);
  });

  it('末尾多一个空行算 1 行外部改动（与 line-change-stats 的多重集口径一致）', () => {
    // `toComparableLines` 只丢弃**一个**尾部空行，所以 `a\nb\n\n` 的行视图是
    // `['a','b','']`，比 `a\nb\n` 的 `['a','b']` 多一行；`countLineChanges` 同样把
    // 这种情况算作 `additions: 1`。归因沿用同一份行视图，两者不得分叉——否则会出现
    // 「统计说加了 1 行，归因说没人改过」这种自相矛盾的展示。
    expect(attributedHunks('a\nb\n', 'a\nb\n\n')).toEqual([{ startLine: 3, endLine: 3 }]);
  });

  it('外部只删除行 → 不产出块（被删的行不在 current 里，标不出来）', () => {
    const hunks = attributedHunks(joined('a', 'b', 'c'), joined('a', 'c'));

    // 这是刻意的口径：hunk 表达的是「current 里的哪一段是外部的」，
    // 而 agent 写的 `b` 已被删除、在展示里本就不存在。
    expect(hunks).toEqual([]);
  });

  it('外部把中间整段删掉 → 同样不产出块，但相邻行不误标', () => {
    const hunks = attributedHunks(joined('a', 'b', 'c', 'd', 'e'), joined('a', 'e'));

    expect(hunks).toEqual([]);
  });

  it('没有 agent 基线 → 明确返回 no-agent-baseline，而不是「整个文件都外部」', () => {
    // 这个区别很重要：从未被 agent 改过的文件，不存在「外部改动」这个概念。
    expect(attributeExternalHunks({ agentAfter: null, currentText: joined('a') })).toEqual({
      kind: 'no-agent-baseline',
    });
  });

  it('基线是空文件 → 当前全部内容都是外部新增', () => {
    const hunks = attributedHunks('', joined('a', 'b'));

    expect(hunks).toEqual([{ startLine: 1, endLine: 2 }]);
  });
});

describe('attributeExternalHunks · 预算保护', () => {
  it('中间段超过 LCS 单元预算 → 如实返回 too-large，不猜', () => {
    // 两侧行内容完全不同 → 公共前后缀都裁不掉 → 中间段就是全长。
    const lineCount = Math.ceil(Math.sqrt(MAX_ATTRIBUTION_CELLS)) + 1;
    const baseline = `${Array.from({ length: lineCount }, (_unused, i) => `base-${i}`).join('\n')}\n`;
    const current = `${Array.from({ length: lineCount }, (_unused, i) => `cur-${i}`).join('\n')}\n`;

    const result = attributeExternalHunks({ agentAfter: baseline, currentText: current });

    // 标错的归因比不标更糟：用户会据此跳过本该审的改动。
    expect(result.kind).toBe('too-large');
    if (result.kind === 'too-large') {
      expect(result.comparedLines).toBe(lineCount * 2);
    }
  });

  it('公共前后缀裁得掉时，同样规模的文件仍可归因', () => {
    // 2000 行原样 + 尾部加 1 行：中间段为空，不触发预算。
    const body = Array.from({ length: 2000 }, (_unused, i) => `line-${i}`);
    const baseline = joined(...body);
    const current = joined(...body, 'external-line');

    const hunks = attributedHunks(baseline, current);

    expect(hunks).toEqual([{ startLine: 2001, endLine: 2001 }]);
  });
});
