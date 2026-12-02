import { describe, expect, it } from 'vitest';
import {
  decodeSessionListCursor,
  encodeSessionListCursor,
  SESSION_LIST_CURSOR_MAX_LENGTH,
} from '../../session/session-list-cursor.js';

describe('session-list-cursor', () => {
  it('编解码往返保持原值', () => {
    const cursor = { updatedAt: '2026-11-18 15:48:55', id: 'sess_abc123' };

    const encoded = encodeSessionListCursor(cursor);

    expect(decodeSessionListCursor(encoded)).toEqual(cursor);
  });

  it('游标是不透明字符串：不直接暴露 updated_at / id 原文', () => {
    const encoded = encodeSessionListCursor({ updatedAt: '2026-11-18 15:48:55', id: 'sess_abc' });

    expect(encoded).not.toContain('2026-11-18');
    expect(encoded).not.toContain('sess_abc');
  });

  it('非法输入一律返回 null（调用方据此回 400，不得静默退回第一页）', () => {
    expect(decodeSessionListCursor('')).toBeNull();
    expect(decodeSessionListCursor('not-base64-json')).toBeNull();
    // 合法 base64url 但内容不是期望形状
    expect(
      decodeSessionListCursor(Buffer.from('{"u":1,"i":"x"}').toString('base64url')),
    ).toBeNull();
    expect(decodeSessionListCursor(Buffer.from('{"u":"x"}').toString('base64url'))).toBeNull();
    expect(decodeSessionListCursor(Buffer.from('{"i":"x"}').toString('base64url'))).toBeNull();
    expect(decodeSessionListCursor(Buffer.from('"plain"').toString('base64url'))).toBeNull();
    expect(decodeSessionListCursor(Buffer.from('null').toString('base64url'))).toBeNull();
  });

  it('超长游标直接拒绝（防止把大字符串塞进解码路径）', () => {
    expect(decodeSessionListCursor('a'.repeat(SESSION_LIST_CURSOR_MAX_LENGTH + 1))).toBeNull();
  });

  it('空字符串字段视为非法', () => {
    expect(
      decodeSessionListCursor(Buffer.from('{"u":"","i":"x"}').toString('base64url')),
    ).toBeNull();
    expect(
      decodeSessionListCursor(Buffer.from('{"u":"x","i":""}').toString('base64url')),
    ).toBeNull();
  });
});
