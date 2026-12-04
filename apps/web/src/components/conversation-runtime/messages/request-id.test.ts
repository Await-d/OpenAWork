import { describe, expect, it } from 'vitest';
import { resolveNextAssistantRoundIndex } from '../stream/round-request-id.js';
import {
  canAdoptSnapshotRound,
  isDerivedAssistantRequestId,
  resolveAssistantRoundIndex,
  resolveBaseRequestId,
  resolveTrailingRequestBaseId,
  resolveTrailingRequestRoundIndex,
} from './request-id.js';

describe('isDerivedAssistantRequestId', () => {
  it('接受 `<base>:assistant:<纯数字>`', () => {
    expect(isDerivedAssistantRequestId('req-1:assistant:4', 'req-1')).toBe(true);
    expect(isDerivedAssistantRequestId('req-1:assistant:12', 'req-1')).toBe(true);
  });

  it('拒绝空轮次 / 非数字轮次 / 不同 base / 缺值', () => {
    expect(isDerivedAssistantRequestId('req-1:assistant:', 'req-1')).toBe(false);
    expect(isDerivedAssistantRequestId('req-1:assistant:x', 'req-1')).toBe(false);
    expect(isDerivedAssistantRequestId('req-2:assistant:4', 'req-1')).toBe(false);
    expect(isDerivedAssistantRequestId('req-1', 'req-1')).toBe(false);
    expect(isDerivedAssistantRequestId(undefined, 'req-1')).toBe(false);
  });
});

describe('canAdoptSnapshotRound', () => {
  it('本地 base id 可以对齐到快照的中间轮派生 id', () => {
    expect(canAdoptSnapshotRound('req-1', 'req-1:assistant:4')).toBe(true);
    expect(canAdoptSnapshotRound('req-1', 'req-1')).toBe(true);
  });

  it('反方向（本地派生 vs 快照 base）不得对齐：那是中间轮 vs 终轮', () => {
    expect(canAdoptSnapshotRound('req-1:assistant:1', 'req-1')).toBe(false);
  });

  it('同一请求的不同中间轮不互认', () => {
    expect(canAdoptSnapshotRound('req-1:assistant:4', 'req-1:assistant:5')).toBe(false);
    expect(canAdoptSnapshotRound('req-1:assistant:1', 'req-1:assistant:1')).toBe(true);
  });

  it('不同请求互不认，任一侧缺失不构成冲突', () => {
    expect(canAdoptSnapshotRound('req-1', 'req-2:assistant:1')).toBe(false);
    expect(canAdoptSnapshotRound('req-1:assistant:1', 'req-2:assistant:1')).toBe(false);
    expect(canAdoptSnapshotRound(undefined, 'req-1:assistant:1')).toBe(true);
    expect(canAdoptSnapshotRound('req-1', undefined)).toBe(true);
  });
});

/**
 * 回归：「轮次号错位导致同一段回复渲染成两条气泡」的**错位源**修复。
 *
 * 现场链路（chat 页审批 / 提问提交后的续跑）：
 *
 * 1. 暂停会清掉网关 runtime thread，`/recovery` 的 `usage.round` 随之缺失；
 * 2. attach 往往先于活跃流登记到达，`getActiveStreamClientRequestId()` 返回 null；
 * 3. 旧实现此时直接退回 `fallbackRound`，而它由缺失的 usage 算出 1；
 * 4. 于是本地把续跑轮提交成 `<req>:assistant:1`，网关从库里反推出 `<req>:assistant:3`；
 * 5. 两侧 `clientRequestId` 字面不等，快照对账的三道判据都判成「不同轮次」⇒ 两条气泡。
 *
 * 修复是**不去动去重层**（放宽会破坏「本地派生 vs 快照 base 不得折叠」这条既有
 * 不变量），而是把 base 请求 id 从本地历史里还原出来，让轮次号与网关同源推导。
 */
describe('resolveBaseRequestId + 轮次反推（错位源修复）', () => {
  it('派生 id 去掉轮次号后得到 base', () => {
    expect(resolveBaseRequestId('req-1:assistant:1')).toBe('req-1');
    expect(resolveBaseRequestId('req-1:assistant:12')).toBe('req-1');
  });

  it('已是 base / 非派生形态原样返回', () => {
    expect(resolveBaseRequestId('req-1')).toBe('req-1');
    expect(resolveBaseRequestId('req-1:assistant:x')).toBe('req-1:assistant:x');
    expect(resolveBaseRequestId('req-1:assistant:')).toBe('req-1:assistant:');
  });

  it('缺值返回 undefined', () => {
    expect(resolveBaseRequestId(undefined)).toBeUndefined();
    expect(resolveBaseRequestId('')).toBeUndefined();
  });

  it('从历史里还原 base 后，反推出的轮次号与网关一致（不再退化为 1）', () => {
    // 现场：用户隔了一会儿才提交。恢复快照没有 usage.round（暂停清了 runtime
    // thread），活跃流也还没登记 —— 旧实现的 fallback 就直接用 1。
    const messages = [{ role: 'assistant', clientRequestId: 'req-1:assistant:1' }];
    const fallbackRound = 1;

    const base = resolveBaseRequestId(messages[0]?.clientRequestId);
    expect(base).toBe('req-1');

    // 真正驱动产品代码：与网关 `deriveResumeRound` 同语义的反推。
    // 旧行为（无 base，只用 fallback）会得到 1，与网关的 `max+1 = 2` 错位。
    expect(
      resolveNextAssistantRoundIndex({
        clientRequestId: base!,
        fallbackRound,
        messages,
      }),
    ).toBe(2);
  });
});

/**
 * 尾部还原的**护栏**：不能穿过用户轮去取更早请求的 base。
 *
 * 暂停不禁止用户在同一会话里继续发消息，那会让历史尾部变成
 * `... :assistant:1(old) / user(new)`。此时若按旧助手消息的 base 反推，就会把
 * 旧请求的历史轮次号套到新请求的累积上 —— 比「推不出、退回 fallback」错得更远。
 */
describe('resolveTrailingRequestBaseId', () => {
  it('尾部是助手消息时取其 base', () => {
    expect(
      resolveTrailingRequestBaseId([
        { role: 'user' },
        { role: 'assistant', clientRequestId: 'req-1:assistant:3' },
      ]),
    ).toBe('req-1');
  });

  it('遇到用户轮立即放弃，绝不穿越去取更早请求的 base', () => {
    expect(
      resolveTrailingRequestBaseId([
        { role: 'user' },
        { role: 'assistant', clientRequestId: 'req-1:assistant:3' },
        { role: 'user' },
      ]),
    ).toBeUndefined();
  });

  it('跳过无 id 的助手侧条目（本地事件卡），继续往前找', () => {
    expect(
      resolveTrailingRequestBaseId([
        { role: 'assistant', clientRequestId: 'req-1:assistant:2' },
        { role: 'assistant' },
      ]),
    ).toBe('req-1');
  });

  it('空历史或全是无 id 的助手消息时返回 undefined', () => {
    expect(resolveTrailingRequestBaseId([])).toBeUndefined();
    expect(resolveTrailingRequestBaseId([{ role: 'assistant' }])).toBeUndefined();
  });
});

/**
 * 回归：**会话首条提问可以从 user 取 base**（attach 未成功时的唯一来源）。
 *
 * `attachStreamClientRequestId` 只在 `case 'attached'` 里赋值；`no_active_stream`
 * 重试中或连接失败时它仍是 null，而首轮**没有任何 assistant 可回溯**。不从这里取，
 * 本轮提交就不带 `clientRequestId`，随后所有「同轮强身份」判据（写入层替换、快照
 * 等价）对它整体失效 —— 同一段回复以两条并存且无法收敛。
 *
 * 护栏同样重要：暂停等审批期间用户可能已经发了下一条消息，此时尾部是
 * `assistant(旧轮) / user(新请求)`，取它会把旧请求的轮次号套到新请求上。
 */
describe('resolveTrailingRequestBaseId：首条提问 vs 新请求', () => {
  it('会话首条 user（之前没有任何 assistant）⇒ 取它的 base', () => {
    expect(resolveTrailingRequestBaseId([{ role: 'user', clientRequestId: 'req-1' }])).toBe(
      'req-1',
    );
  });

  it('首轮 user + 尾部无 id 的助手消息 ⇒ 仍回退到该 user 的 base', () => {
    expect(
      resolveTrailingRequestBaseId([
        { role: 'user', clientRequestId: 'req-1' },
        { role: 'assistant' },
      ]),
    ).toBe('req-1');
  });

  it('尾部 user 但之前已有 assistant ⇒ 视为新请求，返回 undefined', () => {
    expect(
      resolveTrailingRequestBaseId([
        { role: 'user', clientRequestId: 'req-1' },
        { role: 'assistant', clientRequestId: 'req-1:assistant:1' },
        { role: 'user', clientRequestId: 'req-2' },
      ]),
    ).toBeUndefined();
  });

  it('尾部 assistant 有派生 id ⇒ 还原 base（既有语义不变）', () => {
    expect(
      resolveTrailingRequestBaseId([
        { role: 'user', clientRequestId: 'req-1' },
        { role: 'assistant', clientRequestId: 'req-1:assistant:2' },
      ]),
    ).toBe('req-1');
  });

  it('首条 user 自身没有 clientRequestId ⇒ undefined（不凭空造 id）', () => {
    expect(resolveTrailingRequestBaseId([{ role: 'user' }])).toBeUndefined();
  });
});

/**
 * 回归：**从派生 id 解析轮次号**，用于 attach 重放期间判断「已提交到第几轮」。
 *
 * 现场（用户提问 / 审批暂停后提交）：暂停清掉网关 runtime thread，`/recovery` 的
 * `usage.round` 随之缺失；attach 从 `seq 0` 重放时，已提交轮的 `text_delta` 会被
 * 再推一遍。`text_delta` 事件本身不带轮次字段，而 `usage` 只在轮**结束**时下发 ——
 * 没有本地轮次兜底，重放内容会被当成新输出重新累积，收尾时提交成第二条消息。
 */
describe('resolveAssistantRoundIndex', () => {
  it('从派生 id 取出轮次号', () => {
    expect(resolveAssistantRoundIndex('req-1:assistant:3')).toBe(3);
    expect(resolveAssistantRoundIndex('req-1:assistant:12')).toBe(12);
  });

  it('非派生形态 / 缺值 / 非数字轮次返回 null', () => {
    expect(resolveAssistantRoundIndex('req-1')).toBeNull();
    expect(resolveAssistantRoundIndex('req-1:assistant:')).toBeNull();
    expect(resolveAssistantRoundIndex('req-1:assistant:x')).toBeNull();
    expect(resolveAssistantRoundIndex(undefined)).toBeNull();
    expect(resolveAssistantRoundIndex('')).toBeNull();
  });
});

describe('resolveTrailingRequestRoundIndex', () => {
  it('取尾部助手消息的轮次号', () => {
    expect(
      resolveTrailingRequestRoundIndex([
        { role: 'user', clientRequestId: 'req-1' },
        { role: 'assistant', clientRequestId: 'req-1:assistant:2' },
      ]),
    ).toBe(2);
  });

  it('遇到用户轮立即放弃：不跨用户轮取旧请求的轮次号', () => {
    expect(
      resolveTrailingRequestRoundIndex([
        { role: 'assistant', clientRequestId: 'req-1:assistant:5' },
        { role: 'user', clientRequestId: 'req-2' },
      ]),
    ).toBeNull();
  });

  it('跳过无 id 的助手侧条目（本地事件卡）继续往前找', () => {
    expect(
      resolveTrailingRequestRoundIndex([
        { role: 'assistant', clientRequestId: 'req-1:assistant:4' },
        { role: 'assistant' },
      ]),
    ).toBe(4);
  });

  it('空历史 / 全是无 id 的助手消息返回 null', () => {
    expect(resolveTrailingRequestRoundIndex([])).toBeNull();
    expect(resolveTrailingRequestRoundIndex([{ role: 'assistant' }])).toBeNull();
  });
});
