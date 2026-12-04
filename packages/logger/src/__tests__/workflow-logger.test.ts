/**
 * `WorkflowLogger` 的收尾档位。
 *
 * 这里锁的是**取消 ≠ 失败**这条契约：`status` 会被落库策略与排障面板读取，
 * 一句「取消记成 error」就会让用户每切一次会话多一条失败记录。
 */

import { describe, expect, it } from 'vitest';
import { WorkflowLogger } from '../workflow-logger.js';

describe('WorkflowLogger.cancel', () => {
  it('把步骤标成 cancelled，而不是 error', () => {
    const logger = new WorkflowLogger();
    const step = logger.start('request.handle', undefined, { method: 'GET' });

    logger.cancel(step, 'request aborted', { statusCode: 499 });

    expect(step.status).toBe('cancelled');
    expect(step.message).toBe('request aborted');
    // 已有字段与新增字段合并，不覆盖 `start` 时写入的内容。
    expect(step.fields).toEqual({ method: 'GET', statusCode: 499 });
    expect(typeof step.durationMs).toBe('number');
  });

  it('重复调用仍可补写 message（收尾路径可能不带文案，先到先得）', () => {
    const logger = new WorkflowLogger();
    const step = logger.start('request.handle');

    logger.cancel(step);
    expect(step.status).toBe('cancelled');

    // 取消是幂等的：状态不变，但补上来的 message 不该被丢弃。
    logger.cancel(step, 'second pass');
    expect(step.status).toBe('cancelled');
    expect(step.message).toBe('second pass');
  });
});
