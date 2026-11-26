import { describe, expect, it } from 'vitest';
import { filterDiagnosticsByWorkspace, isPathInside } from './diagnostics-scope.js';

describe('isPathInside', () => {
  it('接受子路径与目录自身', () => {
    expect(isPathInside('/repo/a.ts', '/repo')).toBe(true);
    expect(isPathInside('/repo/packages/core/a.ts', '/repo')).toBe(true);
    expect(isPathInside('/repo', '/repo')).toBe(true);
  });

  it('拒绝前缀相同但并非子目录的路径', () => {
    // 这是 `startsWith` 判断最典型的误判：`/repo-other` 以 `/repo` 开头，
    // 却是另一个项目。
    expect(isPathInside('/repo-other/a.ts', '/repo')).toBe(false);
    expect(isPathInside('/repo2/a.ts', '/repo')).toBe(false);
  });

  it('拒绝父目录与无关路径', () => {
    expect(isPathInside('/repo', '/repo/packages/core')).toBe(false);
    expect(isPathInside('/somewhere/else/a.ts', '/repo')).toBe(false);
  });

  it('空值不视为在范围内', () => {
    expect(isPathInside('', '/repo')).toBe(false);
    expect(isPathInside('/repo/a.ts', '')).toBe(false);
  });
});

describe('filterDiagnosticsByWorkspace', () => {
  it('只保留工作区内的文件诊断', () => {
    const input = {
      '/repo/src/a.ts': [{ message: 'in-repo' }],
      '/repo-other/src/a.ts': [{ message: 'other-repo' }],
    };

    expect(filterDiagnosticsByWorkspace(input, '/repo')).toEqual({
      '/repo/src/a.ts': [{ message: 'in-repo' }],
    });
  });

  it('未指定工作区时原样返回（未绑定工作区的会话保持全量语义）', () => {
    const input = { '/repo/src/a.ts': [] };
    expect(filterDiagnosticsByWorkspace(input)).toBe(input);
  });

  it('工作区内无文件时返回空映射', () => {
    expect(filterDiagnosticsByWorkspace({ '/other/a.ts': [] }, '/repo')).toEqual({});
  });
});
