/**
 * 「本地 / 远端」判据的回归测试。
 *
 * 现场（2026-12-01）：`GET /workspace/file` 501 × 129、`GET /workspace/tree` 501 × 15，
 * 只有 9 个文件被反复重试。全部 `path` 都落在网关本地工作区根内，但请求带了
 * `sessionId`（SSH 绑定会话）、**没带** `workspaceRoot`，于是
 * `isLocalWorkspaceRoot(undefined)` 恒为 false → 改道远端 SFTP → 远端未启用 sftp 时
 * 每条预览都变成 501（用户侧表现：文件预览完全打不开）。
 *
 * 修复后：`workspaceRoot` 缺失时用 `path` 兜底判定。本文件钉住四条边界，
 * 尤其是「调用方明确给出远端根时不得因 path 长得像本地路径而改判」——
 * 那是数据正确性边界，不是性能优化。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type * as PreviewModule from '../../workspace/ssh-workspace-preview.js';

type PreviewExports = typeof PreviewModule;

let isLocalWorkspaceRequest: PreviewExports['isLocalWorkspaceRequest'];

const LOCAL_ROOT = mkdtempSync(join(tmpdir(), 'openawork-local-request-'));
const REMOTE_ROOT = '/home/dev/remote-project';

beforeAll(async () => {
  // `WORKSPACE_ROOTS` 在 `infra/db.ts` 模块首次求值时固化，因此必须在 import 之前设好。
  process.env['WORKSPACE_ROOT'] = LOCAL_ROOT;
  process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
  process.env['DATABASE_URL'] = ':memory:';
  process.env['JWT_SECRET'] = 'ssh-local-request-test-secret-1234567890';
  process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
  const mod = await import('../../workspace/ssh-workspace-preview.js');
  isLocalWorkspaceRequest = mod.isLocalWorkspaceRequest;
});

afterAll(() => {
  rmSync(LOCAL_ROOT, { recursive: true, force: true });
});

describe('isLocalWorkspaceRequest', () => {
  it('workspaceRoot 落在本地根内 → 本地读取', () => {
    expect(isLocalWorkspaceRequest({ workspaceRoot: LOCAL_ROOT })).toBe(true);
    expect(isLocalWorkspaceRequest({ workspaceRoot: join(LOCAL_ROOT, 'apps/web') })).toBe(true);
  });

  it('workspaceRoot 缺失、path 落在本地根内 → 本地读取（2026-12-01 修复点）', () => {
    expect(isLocalWorkspaceRequest({ path: join(LOCAL_ROOT, '.gitignore') })).toBe(true);
    expect(isLocalWorkspaceRequest({ path: join(LOCAL_ROOT, 'src/app.ts') })).toBe(true);
  });

  it('workspaceRoot 缺失、path 是远端 POSIX 路径 → 远端读取', () => {
    expect(isLocalWorkspaceRequest({ path: `${REMOTE_ROOT}/src/app.ts` })).toBe(false);
    expect(isLocalWorkspaceRequest({ path: '/srv/other/file.ts' })).toBe(false);
  });

  it('明确给出远端根时不得因 path 在本地根内而改判（数据正确性边界）', () => {
    expect(
      isLocalWorkspaceRequest({ workspaceRoot: REMOTE_ROOT, path: join(LOCAL_ROOT, 'a.ts') }),
    ).toBe(false);
  });

  it('两者都缺失 / 只有空白 → 不走本地（保守）', () => {
    expect(isLocalWorkspaceRequest({})).toBe(false);
    expect(isLocalWorkspaceRequest({ workspaceRoot: '   ' })).toBe(false);
    expect(isLocalWorkspaceRequest({ path: '   ' })).toBe(false);
  });
});
