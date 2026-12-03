import { describe, expect, it } from 'vitest';
import {
  buildWorkspaceFileEtag,
  evaluateFileConditionalRequest,
} from '../../workspace/workspace-file-etag.js';

/**
 * 文件预览条件请求的纯函数测试。
 *
 * 这里锁的是「ETag 怎么算」与「什么情况下能回 304」两条判定。路由级行为（304 的
 * 响应体为空、413 优先于 304、304 不占并发预算）在
 * `__tests__/routes/workspace-routes.test.ts` 里覆盖。
 */
describe('buildWorkspaceFileEtag', () => {
  it('用弱校验前缀 + size + 微秒 mtime 组成标签', () => {
    expect(buildWorkspaceFileEtag({ size: 553, mtimeMs: 1_796_194_339_123.456 })).toBe(
      'W/"f-553-1796194339123456"',
    );
  });

  it('同一 size 不同 mtime 产出不同标签', () => {
    const base = buildWorkspaceFileEtag({ size: 100, mtimeMs: 1_000 });
    const rewritten = buildWorkspaceFileEtag({ size: 100, mtimeMs: 2_000 });
    expect(base).not.toBe(rewritten);
  });

  it('同一 mtime 不同 size 产出不同标签', () => {
    const base = buildWorkspaceFileEtag({ size: 100, mtimeMs: 1_000 });
    const appended = buildWorkspaceFileEtag({ size: 101, mtimeMs: 1_000 });
    expect(base).not.toBe(appended);
  });

  it('亚毫秒差异也要区分开（同一毫秒内的两次写入）', () => {
    const first = buildWorkspaceFileEtag({ size: 10, mtimeMs: 1_700_000_000_000.1 });
    const second = buildWorkspaceFileEtag({ size: 10, mtimeMs: 1_700_000_000_000.2 });
    expect(first).not.toBe(second);
  });

  it('非有限值退化为 0 而不是抛错', () => {
    expect(buildWorkspaceFileEtag({ size: Number.NaN, mtimeMs: Number.NaN })).toBe('W/"f-0-0"');
  });

  it('小数 size 截断成整数，避免浮点表示混进标签', () => {
    expect(buildWorkspaceFileEtag({ size: 12.9, mtimeMs: 0 })).toBe('W/"f-12-0"');
  });
});

describe('evaluateFileConditionalRequest', () => {
  const stat = { size: 553, mtimeMs: 1_796_194_339_123.456 };
  const etag = buildWorkspaceFileEtag(stat);

  it('没有条件头时回 notModified=false', () => {
    expect(evaluateFileConditionalRequest({ ifNoneMatch: undefined, stat })).toEqual({
      etag,
      notModified: false,
    });
  });

  it('条件头为空串 / 全空白时不命中', () => {
    expect(evaluateFileConditionalRequest({ ifNoneMatch: '', stat }).notModified).toBe(false);
    expect(evaluateFileConditionalRequest({ ifNoneMatch: '   ', stat }).notModified).toBe(false);
  });

  it('原样回传弱标签时命中', () => {
    expect(evaluateFileConditionalRequest({ ifNoneMatch: etag, stat }).notModified).toBe(true);
  });

  it('客户端去掉 W/ 前缀回传时仍命中（弱比较）', () => {
    expect(
      evaluateFileConditionalRequest({ ifNoneMatch: etag.replace('W/', ''), stat }).notModified,
    ).toBe(true);
  });

  it('多值列表里命中其一即算命中', () => {
    expect(
      evaluateFileConditionalRequest({
        ifNoneMatch: '"other", W/"another", ' + etag,
        stat,
      }).notModified,
    ).toBe(true);
  });

  it('通配 * 命中任何当前表示', () => {
    expect(evaluateFileConditionalRequest({ ifNoneMatch: '*', stat }).notModified).toBe(true);
  });

  it('标签不同（文件已变）时不命中', () => {
    const changed = { size: stat.size, mtimeMs: stat.mtimeMs + 1 };
    expect(evaluateFileConditionalRequest({ ifNoneMatch: etag, stat: changed }).notModified).toBe(
      false,
    );
  });

  it('返回的 etag 始终是当前 stat 的标签，与是否命中无关', () => {
    const stale = 'W/"f-1-1"';
    expect(evaluateFileConditionalRequest({ ifNoneMatch: stale, stat })).toEqual({
      etag,
      notModified: false,
    });
  });
});
