import { describe, expect, it } from 'vitest';
import {
  createRoundAssistantRequestId,
  hasMatchingPersistedToolCallIds,
  resolveAttachCommitRoundIndex,
  resolveNextAssistantRoundIndex,
} from './round-request-id.js';

describe('hasMatchingPersistedToolCallIds', () => {
  it('recognizes tool calls already committed in assistant history', () => {
    expect(
      hasMatchingPersistedToolCallIds(new Set(['tool-1', 'tool-2']), new Set(['tool-1', 'tool-2'])),
    ).toBe(true);
  });

  it('does not treat a new tool call as persisted', () => {
    expect(hasMatchingPersistedToolCallIds(new Set(['tool-old']), new Set(['tool-new']))).toBe(
      false,
    );
  });

  it('does not match when only part of a tool round is persisted', () => {
    expect(
      hasMatchingPersistedToolCallIds(new Set(['tool-1']), new Set(['tool-1', 'tool-2'])),
    ).toBe(false);
  });

  it('does not treat an empty set as evidence of a tool replay', () => {
    expect(hasMatchingPersistedToolCallIds(new Set(['tool-1']), new Set())).toBe(false);
  });
});

describe('createRoundAssistantRequestId', () => {
  it('按网关的中间轮次格式拼接请求 ID 与轮次序号', () => {
    expect(createRoundAssistantRequestId('req-1', 2)).toBe('req-1:assistant:2');
  });

  it('轮次序号为 1 时同样保留后缀', () => {
    expect(createRoundAssistantRequestId('req-1', 1)).toBe('req-1:assistant:1');
  });
});

describe('resolveNextAssistantRoundIndex', () => {
  const REQUEST = 'req-A';

  it('从已落库的历史反推下一轮，避免沿用偏小的旧快照轮次', () => {
    // 提问暂停：/recovery 的 runEvents 为空，快照仍是若干轮之前，fallback 只到 3；
    // 但历史里已经有 1..11 轮，网关续跑会用 12。
    expect(
      resolveNextAssistantRoundIndex({
        clientRequestId: REQUEST,
        fallbackRound: 3,
        messages: [
          { clientRequestId: `${REQUEST}:assistant:1` },
          { clientRequestId: `${REQUEST}:assistant:9` },
          { clientRequestId: `${REQUEST}:assistant:11` },
        ],
      }),
    ).toBe(12);
  });

  it('历史轮次落后于已推进的本地轮次时取较大者（不回退）', () => {
    expect(
      resolveNextAssistantRoundIndex({
        clientRequestId: REQUEST,
        fallbackRound: 8,
        messages: [{ clientRequestId: `${REQUEST}:assistant:2` }],
      }),
    ).toBe(8);
  });

  it('只认同一请求的中间轮，忽略最终轮与其它请求、缺失字段', () => {
    expect(
      resolveNextAssistantRoundIndex({
        clientRequestId: REQUEST,
        fallbackRound: 2,
        messages: [
          // 最终轮用的是裸请求 id，不带轮次后缀
          { clientRequestId: REQUEST },
          { clientRequestId: 'req-B:assistant:99' },
          { clientRequestId: undefined },
          {},
          { clientRequestId: `${REQUEST}:assistant:4` },
        ],
      }),
    ).toBe(5);
  });

  it('历史里没有可解析轮次时回落到 fallback，且下界为 1', () => {
    expect(
      resolveNextAssistantRoundIndex({
        clientRequestId: REQUEST,
        fallbackRound: 1,
        messages: [{ clientRequestId: REQUEST }],
      }),
    ).toBe(1);
    expect(
      resolveNextAssistantRoundIndex({
        clientRequestId: REQUEST,
        fallbackRound: 0,
        messages: [],
      }),
    ).toBe(1);
  });

  it('忽略非数字后缀，不会被 NaN 污染成回退', () => {
    expect(
      resolveNextAssistantRoundIndex({
        clientRequestId: REQUEST,
        fallbackRound: 5,
        messages: [
          { clientRequestId: `${REQUEST}:assistant:abc` },
          { clientRequestId: `${REQUEST}:assistant:3` },
        ],
      }),
    ).toBe(5);
  });

  it('历史为 null 时不抛错（组件初始化 / 未加载完成）', () => {
    expect(
      resolveNextAssistantRoundIndex({
        clientRequestId: REQUEST,
        fallbackRound: 6,
        messages: null,
      }),
    ).toBe(6);
  });
});

/**
 * 现场缺陷：提交一次交互（AskUserQuestion / 审批）后，**整段历史被追加渲染一遍**，
 * 刷新才正常。
 *
 * 成因链（已用日志确认）：一次交互后发生多次 attach（重连 / 重新附着），每次都走
 * 一遍收尾提交。`resolveNextAssistantRoundIndex` 取的是「当前历史里的最大轮次 +1」，
 * 而历史里已经有上一次提交的那条 ⇒ 反推出的号更大 ⇒ 两次提交的 `clientRequestId`
 * 不同 ⇒ `replaceOrAppendStreamedAssistantMessage` 判定为不同消息 ⇒ 追加一条。
 * 连接抖三次就重复三条。
 *
 * 收口在 `resolveAttachCommitRoundIndex`：同一请求且「从已开始的一轮接续」时，
 * 复用上次提交的轮次号，让收尾命中**同身份替换**而不是追加。
 */
describe('resolveAttachCommitRoundIndex', () => {
  const BASE = '73bb9164-3b72-4ca0-a840-a4c3d60f2cb3';
  /** 上一次提交那轮的正文。 */
  const COMMITTED_TEXT = '网关已在 8000 端口运行';
  /**
   * 同一轮被重复提交时的正文：**一字不差**。
   *
   * 提交发生在轮边界，此时这一轮的正文已经完整；重连后再提交一次，拿到的必然是
   * 同一份。所以「完全相等」是唯一可用的内容判据。
   */
  const SAME_ROUND_TEXT = COMMITTED_TEXT;
  /**
   * 下一轮的典型形状：**以上一轮的句子开头**，后面接新内容。
   *
   * 它与「同一轮的重复提交」在字面上只差后半段 —— 这正是判据不能用 `includes`
   * 的原因：`includes` 会把它误判成同一轮，于是下一轮被写成上一轮的轮次号并
   * **覆盖掉上一轮**。
   */
  const NEXT_ROUND_TEXT = `${COMMITTED_TEXT}，日志已就绪，继续执行下一步。`;

  function historyWith(...rounds: number[]): { clientRequestId: string }[] {
    return rounds.map((round) => ({ clientRequestId: createRoundAssistantRequestId(BASE, round) }));
  }

  it('重连后沿用上次提交的轮次号，而不是从历史再推一个更大的', () => {
    // 历史里已有 11（上一次 attach 提交的），从历史反推会得到 12。
    expect(
      resolveNextAssistantRoundIndex({
        clientRequestId: BASE,
        fallbackRound: 1,
        messages: historyWith(11),
      }),
    ).toBe(12);

    // 同一请求 + 从已开始的一轮接续 + 本次 attach 尚未提交 + 正文与上次那份一字不差
    // ⇒ 复用 11（收尾命中同身份替换）。
    expect(
      resolveAttachCommitRoundIndex({
        baseRequestId: BASE,
        committedInThisAttach: false,
        fallbackRound: 1,
        messages: historyWith(11),
        pendingText: SAME_ROUND_TEXT,
        previousCommit: { base: BASE, round: 11 },
        previousCommittedText: COMMITTED_TEXT,
        resumedMidRound: true,
      }),
    ).toBe(11);
  });

  it('连续三次 attach 只提交同一个身份，不会递增出新消息', () => {
    const first = resolveAttachCommitRoundIndex({
      baseRequestId: BASE,
      committedInThisAttach: false,
      fallbackRound: 1,
      messages: historyWith(11),
      pendingText: COMMITTED_TEXT,
      previousCommit: null,
      previousCommittedText: null,
      resumedMidRound: true,
    });
    // 首次 attach 没有游标 ⇒ 正常反推。
    expect(first).toBe(12);

    // 第 2、3 次 attach 都复用首次提交的号（真实代码里游标由提交处写入）。
    const second = resolveAttachCommitRoundIndex({
      baseRequestId: BASE,
      committedInThisAttach: false,
      fallbackRound: 1,
      messages: historyWith(11, 12),
      pendingText: SAME_ROUND_TEXT,
      previousCommit: { base: BASE, round: 12 },
      previousCommittedText: COMMITTED_TEXT,
      resumedMidRound: true,
    });
    const third = resolveAttachCommitRoundIndex({
      baseRequestId: BASE,
      committedInThisAttach: false,
      fallbackRound: 1,
      messages: historyWith(11, 12),
      pendingText: SAME_ROUND_TEXT,
      previousCommit: { base: BASE, round: 12 },
      previousCommittedText: COMMITTED_TEXT,
      resumedMidRound: true,
    });
    expect([first, second, third]).toEqual([12, 12, 12]);
  });

  it('本次 attach 已经提交过一轮时不得复用（否则后一轮覆盖前一轮，丢内容）', () => {
    // 一次 attach 期间因工具调用推进到下一轮：游标里已是本轮刚写的 11，
    // 若继续复用，第 12 轮会被写成 `:assistant:11` 并覆盖第 11 轮。
    expect(
      resolveAttachCommitRoundIndex({
        baseRequestId: BASE,
        committedInThisAttach: true,
        fallbackRound: 1,
        messages: historyWith(11),
        pendingText: SAME_ROUND_TEXT,
        previousCommit: { base: BASE, round: 11 },
        previousCommittedText: COMMITTED_TEXT,
        resumedMidRound: true,
      }),
    ).toBe(12);
  });

  it('不是「从已开始的一轮接续」时不复用（快照无正文 ⇒ 这是新轮）', () => {
    expect(
      resolveAttachCommitRoundIndex({
        baseRequestId: BASE,
        committedInThisAttach: false,
        fallbackRound: 1,
        messages: historyWith(11),
        pendingText: SAME_ROUND_TEXT,
        previousCommit: { base: BASE, round: 11 },
        previousCommittedText: COMMITTED_TEXT,
        resumedMidRound: false,
      }),
    ).toBe(12);
  });

  it('不同请求不复用（轮次号空间彼此独立）', () => {
    expect(
      resolveAttachCommitRoundIndex({
        baseRequestId: BASE,
        committedInThisAttach: false,
        fallbackRound: 1,
        messages: historyWith(11),
        pendingText: SAME_ROUND_TEXT,
        previousCommit: { base: 'another-request', round: 3 },
        previousCommittedText: COMMITTED_TEXT,
        resumedMidRound: true,
      }),
    ).toBe(12);
  });

  it('同一请求的下一轮不复用（正文不含上次那份 ⇒ 复用会覆盖上一轮）', () => {
    // 第 11 轮提交后网关继续跑第 12 轮，此时断开重连：`resumedMidRound` 与 base
    // 都与「重复提交」一模一样，唯一区别是正文换了。
    expect(
      resolveAttachCommitRoundIndex({
        baseRequestId: BASE,
        committedInThisAttach: false,
        fallbackRound: 1,
        messages: historyWith(11),
        pendingText: '现在检查配置文件是否存在重复项。',
        previousCommit: { base: BASE, round: 11 },
        previousCommittedText: COMMITTED_TEXT,
        resumedMidRound: true,
      }),
    ).toBe(12);
  });

  it('历史里找不到上次提交那条时不复用（宁可重复，不可丢内容）', () => {
    expect(
      resolveAttachCommitRoundIndex({
        baseRequestId: BASE,
        committedInThisAttach: false,
        fallbackRound: 1,
        messages: historyWith(11),
        pendingText: SAME_ROUND_TEXT,
        previousCommit: { base: BASE, round: 11 },
        previousCommittedText: null,
        resumedMidRound: true,
      }),
    ).toBe(12);
  });

  it('上次是纯工具轮（正文为空）时也不复用（否则工具卡被本轮的正文顶掉）', () => {
    // 「没有正文会被覆盖」只看到了正文：那条消息**还带着工具分片**。复用轮次号会让
    // 本次提交命中「同身份替换」（`replaceOrAppendStreamedAssistantMessage`），
    // 把上一轮的工具卡整块换成本轮的正文 —— 丢内容，比多一条重复气泡严重得多。
    expect(
      resolveAttachCommitRoundIndex({
        baseRequestId: BASE,
        committedInThisAttach: false,
        fallbackRound: 1,
        messages: historyWith(11),
        pendingText: '这一轮才有正文',
        previousCommit: { base: BASE, round: 11 },
        previousCommittedText: '   ',
        resumedMidRound: true,
      }),
    ).toBe(12);
  });

  it('下一轮正文以上次那份开头时不得复用（includes 会被这种形态骗过）', () => {
    // 第 11 轮「网关已在 8000 端口运行」提交后，第 12 轮正文
    // 「网关已在 8000 端口运行，日志已就绪，继续执行下一步。」同样「包含」上一份。
    // 按包含判会复用 11 ⇒ 第 12 轮被写成 `:assistant:11` 并**覆盖第 11 轮**。
    expect(
      resolveAttachCommitRoundIndex({
        baseRequestId: BASE,
        committedInThisAttach: false,
        fallbackRound: 1,
        messages: historyWith(11),
        pendingText: NEXT_ROUND_TEXT,
        previousCommit: { base: BASE, round: 11 },
        previousCommittedText: COMMITTED_TEXT,
        resumedMidRound: true,
      }),
    ).toBe(12);
  });

  it('没有游标（首次 attach）时按历史反推', () => {
    expect(
      resolveAttachCommitRoundIndex({
        baseRequestId: BASE,
        committedInThisAttach: false,
        fallbackRound: 4,
        messages: historyWith(2, 5),
        pendingText: SAME_ROUND_TEXT,
        previousCommit: null,
        previousCommittedText: null,
        resumedMidRound: true,
      }),
    ).toBe(6);
  });

  it('解析不出 base 时返回调用方给的下界', () => {
    expect(
      resolveAttachCommitRoundIndex({
        baseRequestId: null,
        committedInThisAttach: false,
        fallbackRound: 7,
        messages: historyWith(11),
        pendingText: SAME_ROUND_TEXT,
        previousCommit: { base: BASE, round: 11 },
        previousCommittedText: COMMITTED_TEXT,
        resumedMidRound: true,
      }),
    ).toBe(7);
  });
});
