import { EventEmitter } from 'node:events';
import type { FastifyReply } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkflowAiDeadline,
  WORKFLOW_AI_REQUEST_BUDGET_MS,
} from '../../routes/workflow-ai-deadline.js';
import { WorkflowLlmTimeoutError } from '../../routes/workflow-llm-errors.js';

/**
 * `reply.raw` 只需要是「能发 close 事件、带 writableEnded」的对象；
 * `app.inject` 下 Fastify 用的是 light-my-request 的 Writable 模拟响应，
 * 形态与此一致（`once` / `off` / `writableEnded`）。
 */
class FakeRawResponse extends EventEmitter {
  writableEnded = false;
}

function createFakeReply(): { reply: FastifyReply; raw: FakeRawResponse } {
  const raw = new FakeRawResponse();
  return { reply: { raw } as unknown as FastifyReply, raw };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createWorkflowAiDeadline', () => {
  it('总预算耗尽时 abort 并标记为超时', () => {
    vi.useFakeTimers();
    const { reply } = createFakeReply();
    const deadline = createWorkflowAiDeadline(reply, 1_000);
    try {
      expect(deadline.signal.aborted).toBe(false);
      expect(deadline.timedOut()).toBe(false);

      vi.advanceTimersByTime(1_000);

      expect(deadline.signal.aborted).toBe(true);
      expect(deadline.timedOut()).toBe(true);
      // abort reason 必须是带类型的超时错误：优化器 / 评估器会把底层异常包进自己的
      // error，只有顺着 cause 认类型才能分辨「超时」与「上游挂了」。
      expect(deadline.signal.reason).toBeInstanceOf(WorkflowLlmTimeoutError);
    } finally {
      deadline.dispose();
    }
  });

  it('客户端断开时标记为 client closed，而不是超时', () => {
    const { reply, raw } = createFakeReply();
    const deadline = createWorkflowAiDeadline(reply, WORKFLOW_AI_REQUEST_BUDGET_MS);
    try {
      raw.emit('close');

      expect(deadline.abortedByClient()).toBe(true);
      // 两个信号都会 abort 同一个 controller；只按 timedOut 判定会把
      // 「用户关掉弹窗」说成「模型超时」。
      expect(deadline.timedOut()).toBe(false);
      expect(deadline.signal.aborted).toBe(true);
    } finally {
      deadline.dispose();
    }
  });

  it('响应已正常收尾时的 close 不算客户端断开', () => {
    const { reply, raw } = createFakeReply();
    const deadline = createWorkflowAiDeadline(reply, WORKFLOW_AI_REQUEST_BUDGET_MS);
    try {
      raw.writableEnded = true;
      raw.emit('close');

      expect(deadline.abortedByClient()).toBe(false);
      expect(deadline.signal.aborted).toBe(false);
    } finally {
      deadline.dispose();
    }
  });

  it('dispose 之后定时器不再 abort，且 close 监听被摘掉', () => {
    vi.useFakeTimers();
    const { reply, raw } = createFakeReply();
    const listenersBefore = raw.listenerCount('close');
    const deadline = createWorkflowAiDeadline(reply, 1_000);

    expect(raw.listenerCount('close')).toBe(listenersBefore + 1);
    deadline.dispose();

    expect(raw.listenerCount('close')).toBe(listenersBefore);
    vi.advanceTimersByTime(1_000);
    expect(deadline.signal.aborted).toBe(false);
  });

  it('剩余预算随时间递减，耗尽后返回 0', async () => {
    const { reply } = createFakeReply();
    const deadline = createWorkflowAiDeadline(reply, 10);
    try {
      expect(deadline.remainingMs()).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(deadline.remainingMs()).toBe(0);
    } finally {
      deadline.dispose();
    }
  });
});
