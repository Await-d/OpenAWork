/**
 * 会话列表条件请求的规则锁死。
 *
 * 这里断言的是**缓存正确性契约**：一旦 ETag 在「内容其实变了」时仍然相等，客户端就会
 * 永远拿着过期列表（表现为「侧栏标题不刷新」这类极难归因的问题）。因此版本号读取、
 * 用户维度隔离、以及 `If-None-Match` 的各种形态都必须钉住。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sqliteGet: vi.fn(),
}));

vi.mock('../../infra/db.js', () => ({
  sqliteGet: mocks.sqliteGet,
}));

import {
  buildSessionListEtag,
  matchesIfNoneMatch,
  readSessionListRevision,
} from '../../session/session-list-etag.js';

beforeEach(() => {
  mocks.sqliteGet.mockReset();
});

describe('readSessionListRevision', () => {
  it('读到版本号时原样返回', () => {
    mocks.sqliteGet.mockReturnValue({ revision: 42 });

    expect(readSessionListRevision()).toBe(42);
  });

  it('行不存在（老库 / 触发器未建成）时退化为 0', () => {
    mocks.sqliteGet.mockReturnValue(undefined);

    expect(readSessionListRevision()).toBe(0);
  });

  it('列值异常时退化为 0，不把 NaN 带进 ETag', () => {
    mocks.sqliteGet.mockReturnValue({ revision: 'not-a-number' });

    expect(readSessionListRevision()).toBe(0);
  });
});

describe('buildSessionListEtag', () => {
  it('同一用户同一版本产出稳定 ETag', () => {
    const first = buildSessionListEtag({ revision: 7, userId: 'u-1' });
    const second = buildSessionListEtag({ revision: 7, userId: 'u-1' });

    expect(first).toBe(second);
  });

  it('版本变化时 ETag 必须变化（否则客户端永远拿 304）', () => {
    const before = buildSessionListEtag({ revision: 7, userId: 'u-1' });
    const after = buildSessionListEtag({ revision: 8, userId: 'u-1' });

    expect(before).not.toBe(after);
  });

  it('不同用户的 ETag 不同（避免跨用户误命中）', () => {
    const a = buildSessionListEtag({ revision: 7, userId: 'u-1' });
    const b = buildSessionListEtag({ revision: 7, userId: 'u-2' });

    expect(a).not.toBe(b);
  });

  it('不泄漏 userId 原文', () => {
    const etag = buildSessionListEtag({ revision: 1, userId: 'user-secret-id' });

    expect(etag).not.toContain('user-secret-id');
    expect(etag.startsWith('"')).toBe(true);
    expect(etag.endsWith('"')).toBe(true);
  });
});

describe('matchesIfNoneMatch', () => {
  const etag = '"sessions-abc-r3"';

  it('无请求头时不命中', () => {
    expect(matchesIfNoneMatch(undefined, etag)).toBe(false);
    expect(matchesIfNoneMatch('', etag)).toBe(false);
    expect(matchesIfNoneMatch('   ', etag)).toBe(false);
  });

  it('精确匹配命中', () => {
    expect(matchesIfNoneMatch(etag, etag)).toBe(true);
  });

  it('逗号分隔的多值里命中任意一个即可', () => {
    expect(matchesIfNoneMatch(`"other", ${etag}`, etag)).toBe(true);
    expect(matchesIfNoneMatch(`"other", "another"`, etag)).toBe(false);
  });

  it('`*` 通配命中', () => {
    expect(matchesIfNoneMatch('*', etag)).toBe(true);
  });

  it('客户端降级成弱校验 `W/` 时仍命中（宽松匹配）', () => {
    expect(matchesIfNoneMatch(`W/${etag}`, etag)).toBe(true);
  });

  it('不同版本不命中', () => {
    expect(matchesIfNoneMatch('"sessions-abc-r4"', etag)).toBe(false);
  });

  it('前后空白不影响判定', () => {
    expect(matchesIfNoneMatch(`  ${etag}  `, etag)).toBe(true);
  });
});
