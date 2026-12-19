import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearPendingInputInsert,
  setPendingInputInsert,
  takePendingInputInsert,
} from './pending-input-insert';

beforeEach(() => {
  clearPendingInputInsert();
});

describe('pending input insert', () => {
  it('匹配会话时返回并消费一次', () => {
    setPendingInputInsert('s-1', ' 上下文片段 ');
    expect(takePendingInputInsert('s-2')).toBeNull();
    expect(takePendingInputInsert('s-1')).toBe('上下文片段');
    expect(takePendingInputInsert('s-1')).toBeNull();
  });

  it('空白文本不写入待处理', () => {
    setPendingInputInsert('s-1', '   ');
    expect(takePendingInputInsert('s-1')).toBeNull();
  });
});
