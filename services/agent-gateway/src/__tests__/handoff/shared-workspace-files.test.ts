import { describe, expect, it } from 'vitest';
import {
  findSharedWorkspacePaths,
  isSharedWorkspacePath,
  normalizeSharedFilePath,
} from '../../handoff/capability/shared-workspace-files.js';

describe('shared workspace files', () => {
  it('识别依赖清单、构建配置、入口注册表与 lockfile', () => {
    expect(isSharedWorkspacePath('package.json')).toBe(true);
    expect(isSharedWorkspacePath('apps/web/package.json')).toBe(true);
    expect(isSharedWorkspacePath('Cargo.toml')).toBe(true);
    expect(isSharedWorkspacePath('crates/blog/Cargo.lock')).toBe(true);
    expect(isSharedWorkspacePath('tsconfig.json')).toBe(true);
    expect(isSharedWorkspacePath('vite.config.ts')).toBe(true);
    expect(isSharedWorkspacePath('services/agent-gateway/src/routes/index.ts')).toBe(true);
    expect(isSharedWorkspacePath('crates/server/src/lib.rs')).toBe(true);
    expect(isSharedWorkspacePath('crates/server/src/auth/mod.rs')).toBe(true);
  });

  it('普通业务文件与单任务部署资产不被误判为收口共享文件', () => {
    expect(isSharedWorkspacePath('src/auth/login.ts')).toBe(false);
    expect(isSharedWorkspacePath('crates/server/src/auth/login.rs')).toBe(false);
    expect(isSharedWorkspacePath('docs/verification/report.md')).toBe(false);
    expect(isSharedWorkspacePath('.dockerignore')).toBe(false);
    expect(isSharedWorkspacePath('.env.example')).toBe(false);
    expect(isSharedWorkspacePath('Dockerfile')).toBe(false);
    expect(isSharedWorkspacePath('')).toBe(false);
  });

  it('规范化反引号与路径分隔符，并去重返回共享文件清单', () => {
    expect(normalizeSharedFilePath('`apps\\web\\package.json`')).toBe('apps/web/package.json');
    expect(
      findSharedWorkspacePaths([
        '`package.json`',
        './package.json',
        'src/a.ts',
        'PACKAGE.JSON',
        'src/routes/index.ts',
      ]),
    ).toEqual(['`package.json`', 'PACKAGE.JSON', 'src/routes/index.ts']);
  });
});
