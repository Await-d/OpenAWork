import { describe, expect, it } from 'vitest';
import type { RunEvent } from '@openAwork/shared';
import { withReplayRound } from '../../session/replay-round.js';

function textDelta(overrides?: Partial<Extract<RunEvent, { type: 'text_delta' }>>): RunEvent {
  return { type: 'text_delta', delta: '片段', ...overrides };
}

function thinkingDelta(
  overrides?: Partial<Extract<RunEvent, { type: 'thinking_delta' }>>,
): RunEvent {
  return { type: 'thinking_delta', delta: '思考', ...overrides };
}

/**
 * 回归：`withReplayRound` 是「重放内容带上轮次」的唯一注入点。
 *
 * 它此前没有任何测试，于是出现过一个不会被任何断言发现的空转：
 * `/stream/attach` 与 `/stream/multi-attach` 传入的 `clientRequestId` 来自
 * `session_run_events.client_request_id`，而该列存的是**请求 base**（无
 * `:assistant:<n>` 后缀）——函数必然早退，`round` 恒为 `undefined`。
 * 真正生效的只有 `stream-replay.ts`（用 `message.clientRequestId`）。
 *
 * 现在 `stream.ts` 在发布 delta 时就带上 `round`（`emitChunk` 会把同一个对象
 * 同时落库与传输），所以「事件自带 round」成为最常见路径 —— 下面第 1 条锁住它。
 */
describe('withReplayRound', () => {
  it('事件已自带 round 时原样返回（落库随 payload_json 保存的新路径）', () => {
    const event = textDelta({ round: 3 });

    const result = withReplayRound(event, 'req-1');

    expect(result).toBe(event);
    expect(result.type === 'text_delta' && result.round).toBe(3);
  });

  it('自带 round 优先于 id 解析结果，不会被覆盖', () => {
    const event = textDelta({ round: 5 });

    // 即便 id 里能解析出 2，也不该覆盖事件自带的 5。
    const result = withReplayRound(event, 'req-1:assistant:2');

    expect(result.type === 'text_delta' && result.round).toBe(5);
  });

  it('从派生 id 解析出轮次（接管路径：message.clientRequestId）', () => {
    const result = withReplayRound(textDelta(), 'req-1:assistant:4');

    expect(result.type === 'text_delta' && result.round).toBe(4);
  });

  it('thinking_delta 同样注入轮次', () => {
    const result = withReplayRound(thinkingDelta(), 'req-1:assistant:2');

    expect(result.type === 'thinking_delta' && result.round).toBe(2);
  });

  it('请求 base（无派生后缀）原样返回：attach 行的 client_request_id 就是这种形态', () => {
    const event = textDelta();

    const result = withReplayRound(event, 'req-1');

    expect(result).toBe(event);
    expect(result.type === 'text_delta' && result.round).toBeUndefined();
  });

  it('缺 clientRequestId 时原样返回', () => {
    const event = textDelta();

    expect(withReplayRound(event, undefined)).toBe(event);
  });

  it('非 delta 事件不注入（只有正文 / 思考需要轮次）', () => {
    const event: RunEvent = {
      type: 'tool_call_delta',
      toolCallId: 'tc-1',
      toolName: 'bash',
      inputDelta: '{}',
    };

    expect(withReplayRound(event, 'req-1:assistant:3')).toBe(event);
  });

  it('轮次号非纯数字时原样返回（不臆造轮次）', () => {
    const event = textDelta();

    expect(withReplayRound(event, 'req-1:assistant:x')).toBe(event);
    expect(withReplayRound(event, 'req-1:assistant:')).toBe(event);
  });
});
