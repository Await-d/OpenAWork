/**
 * `readRequestQueryPath` 回归：请求工作流日志对 404 的定位能力。
 *
 * 背景：`request.handle` 只记 method / path，而 `resolveRequestPath` 会剥掉 query，
 * 于是「GET /workspace/file → 404」在排障包里看不出是哪个文件。补记必须是
 * **白名单** + **截断**，绝不能退化成「整串 query 落库」——query 里有 token。
 */
import { describe, expect, it } from 'vitest';
import { readRequestQueryPath } from '../../runtime/request-query-path.js';

describe('readRequestQueryPath', () => {
  it('从 /workspace/file 的 query 取出 path（并解码）', () => {
    expect(readRequestQueryPath('/workspace/file?path=%2Fwork%2Fa.ts&workspaceRoot=%2Fwork')).toBe(
      '/work/a.ts',
    );
  });

  it('同样覆盖二进制预览端点', () => {
    expect(readRequestQueryPath('/workspace/file/binary?path=/work/a.png')).toBe('/work/a.png');
  });

  it('非白名单端点即使带 path 也不记录', () => {
    expect(readRequestQueryPath('/sessions?path=/work/a.ts')).toBeUndefined();
    expect(readRequestQueryPath('/auth/login?path=/work/a.ts')).toBeUndefined();
  });

  it('没有 query / 没有 path / path 为空时返回 undefined', () => {
    expect(readRequestQueryPath('/workspace/file')).toBeUndefined();
    expect(readRequestQueryPath('/workspace/file?workspaceRoot=/work')).toBeUndefined();
    expect(readRequestQueryPath('/workspace/file?path=')).toBeUndefined();
    expect(readRequestQueryPath('/workspace/file?path=%20%20')).toBeUndefined();
  });

  it('超长 path 截断，避免把异常参数灌进日志表', () => {
    const longPath = `/work/${'a'.repeat(400)}.ts`;
    const recorded = readRequestQueryPath(`/workspace/file?path=${encodeURIComponent(longPath)}`);

    expect(recorded).toHaveLength(300);
    expect(recorded?.endsWith('...')).toBe(true);
  });
});
