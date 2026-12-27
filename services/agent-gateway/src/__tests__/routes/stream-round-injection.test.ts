/**
 * 回归：**正文 / 思考增量的 `round` 必须在 `runModelRound` 的唯一出口注入**。
 *
 * ## 为什么这条用例存在
 *
 * 客户端靠 `round` 区分「重放已提交轮」（丢弃）与「新一轮内容」（接受）——
 * `run-session-attach-effect.ts` 的 `isReplayedCommittedRound`、
 * `use-conversation-stream.ts` 的 `event.round <= committedRoundIndex` 都以它为判据。
 * 缺失时只能退回「`accumulated` 是否已落库」这类启发式，而启发式一旦误判就是
 * **丢内容**（现场：回答提问后的续跑正文整段不进本地缓冲，界面只剩旧内容）。
 *
 * 注入点曾经写在 `stream.ts` 的轮次循环里，只覆盖「普通发送」；回答续跑走
 * `stream-runtime.ts` 的 `continueFromApprovedToolResult`，它的 `writeChunk` 直接
 * `publishSessionRunEvent`，于是续跑整段没有 `round`。而 `withReplayRound` 也补不出来
 * —— `session_run_events.client_request_id` 存的是请求 base，没有 `:assistant:<n>`
 * 后缀（`replay-round.ts` 有实测记录）。
 *
 * 因此这里锁两件事：
 * 1. `buildClientChunk` 的注入语义（哪些类型带 `round`、`error` 的兜底文案）；
 * 2. **注入位置**：唯一出口调用它，且调用方（`stream.ts` / `stream-runtime.ts`）
 *    **不再各自包一层** —— 否则「新增路径忘记包」这类缺陷会重演。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StreamChunk } from '@openAwork/shared';
import {
  buildClientChunk,
  buildTrailingSyntheticMessages,
  shouldInjectTeamStatusPrompt,
} from '../../routes/stream-model-round.js';

const ROUTES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'routes');

function readRoute(file: string): string {
  return readFileSync(join(ROUTES_DIR, file), 'utf8');
}

describe('buildClientChunk：正文 / 思考增量注入轮次号', () => {
  it('text_delta 与 thinking_delta 带上传入的轮次号', () => {
    const text = buildClientChunk(
      { type: 'text_delta', delta: '正文' } as StreamChunk,
      7,
    ) as StreamChunk & { round?: number };
    const thinking = buildClientChunk(
      { type: 'thinking_delta', delta: '思考', itemId: 'item-1' } as StreamChunk,
      7,
    ) as StreamChunk & { round?: number };

    expect(text.round).toBe(7);
    expect(thinking.round).toBe(7);
  });

  it('其它类型不被塞入轮次号（done 等与轮次无关的事件）', () => {
    const done = buildClientChunk(
      { type: 'done', stopReason: 'end_turn' } as StreamChunk,
      7,
    ) as StreamChunk & { round?: number };

    expect(done.round).toBeUndefined();
  });

  it('error 保留原有兜底：technicalDetail 缺失时用 message 顶上', () => {
    const withoutDetail = buildClientChunk(
      { type: 'error', code: 'V2_UPSTREAM_ERROR', message: '上游失败' } as StreamChunk,
      3,
    ) as StreamChunk & { technicalDetail?: string; round?: number };
    const withDetail = buildClientChunk(
      {
        type: 'error',
        code: 'V2_UPSTREAM_ERROR',
        message: '上游失败',
        technicalDetail: '502 Proxy error',
      } as StreamChunk,
      3,
    ) as StreamChunk & { technicalDetail?: string; round?: number };

    expect(withoutDetail.technicalDetail).toBe('上游失败');
    expect(withDetail.technicalDetail).toBe('502 Proxy error');
    // error 不是增量事件，不该带轮次号。
    expect(withoutDetail.round).toBeUndefined();
  });
});

describe('团队状态快照只注入回合首轮', () => {
  it('只有第 1 轮注入 teamStatusPrompt；工具续轮（2 轮起）不得再作为全新 user 消息注入', () => {
    expect(shouldInjectTeamStatusPrompt(1)).toBe(true);
    expect(shouldInjectTeamStatusPrompt(2)).toBe(false);
    expect(shouldInjectTeamStatusPrompt(329)).toBe(false);
  });

  it('buildTrailingSyntheticMessages：首轮带快照，续轮为空，空白快照忽略', () => {
    expect(
      buildTrailingSyntheticMessages({
        round: 1,
        teamStatusPrompt: '[OPENAWORK TEAM STATUS SNAPSHOT]',
      }),
    ).toEqual([{ role: 'user', content: '[OPENAWORK TEAM STATUS SNAPSHOT]' }]);
    expect(
      buildTrailingSyntheticMessages({
        round: 2,
        teamStatusPrompt: '[OPENAWORK TEAM STATUS SNAPSHOT]',
      }),
    ).toEqual([]);
    expect(
      buildTrailingSyntheticMessages({
        round: 1,
        teamStatusPrompt: '   ',
      }),
    ).toEqual([]);
  });

  it('syntheticContinuationPrompt 不受首轮限制，仍按需追加', () => {
    expect(
      buildTrailingSyntheticMessages({
        round: 3,
        syntheticContinuationPrompt: '继续完成未完成任务',
        teamStatusPrompt: '不应出现在第 3 轮',
      }),
    ).toEqual([{ role: 'user', content: '继续完成未完成任务' }]);
  });

  it('runModelRound 使用 buildTrailingSyntheticMessages 构造末尾合成消息', () => {
    const source = readRoute('stream-model-round.ts');
    expect(source).toMatch(/buildTrailingSyntheticMessages\(\{/);
  });
});

describe('轮次号的注入位置（源码守卫）', () => {
  it('runModelRound 的唯一出口用 buildClientChunk 构造下发给客户端的 chunk', () => {
    const source = readRoute('stream-model-round.ts');
    expect(source).toMatch(
      /const clientChunk: StreamChunk = buildClientChunk\(chunkWithMeta, input\.round\);/,
    );
    // 兜底文案必须留在 buildClientChunk 里，不能又散回调用处。
    const inlineErrorBranch =
      /const clientChunk: StreamChunk =\s*\n\s*chunkWithMeta\.type === 'error'/;
    expect(source).not.toMatch(inlineErrorBranch);
  });

  it('两条调用方都不再各自注入轮次号（否则新增路径仍会漏）', () => {
    const streamSource = readRoute('stream.ts');
    const runtimeSource = readRoute('stream-runtime.ts');

    // `stream.ts` 只保留 `writeChunk: emitChunk` 的原样透传。
    expect(streamSource).not.toMatch(
      /writeChunk: \(chunk\)\s*=>\s*\n?\s*chunk\.type === 'text_delta'/,
    );
    // `stream-runtime.ts` 的 writeChunk 直接发布，不得自己拼 `{ ...chunk, round }`。
    // 只匹配这个具体形态：`round: round` 之类的普通字段赋值在别处是合法的。
    expect(runtimeSource).not.toMatch(/\.\.\.\s*chunk\w*,\s*round\b/);
  });
});
