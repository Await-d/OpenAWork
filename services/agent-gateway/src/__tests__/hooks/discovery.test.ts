import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CURSOR_HOOKS_RELATIVE_PATH,
  PROJECT_HOOKS_RELATIVE_PATH,
  USER_HOOKS_FILE_NAME,
  discoverHooks,
  resetHookDiscoveryCacheForTesting,
  selectHooksForEvent,
} from '../../hooks/discovery.js';
import type { HookSpec } from '../../hooks/types.js';

let workDir: string;
let configDir: string;
let workspaceRoot: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'openawork-hooks-discovery-'));
  configDir = join(workDir, 'config');
  workspaceRoot = join(workDir, 'workspace');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  resetHookDiscoveryCacheForTesting();
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function writeHooksFile(absolutePath: string, content: unknown): void {
  mkdirSync(join(absolutePath, '..'), { recursive: true });
  writeFileSync(absolutePath, typeof content === 'string' ? content : JSON.stringify(content));
}

/** 单个 hook 的最小合法配置。 */
function oneHook(event: string, command: string, extra: Record<string, unknown> = {}): unknown {
  return { [event]: [{ name: 'probe', command, ...extra }] };
}

describe('hooks 文件发现', () => {
  it('没有工作区时只发现用户级 hooks', () => {
    writeHooksFile(join(configDir, USER_HOOKS_FILE_NAME), oneHook('Stop', 'echo user'));

    const result = discoverHooks({ configDir, workspaceRoot: null, env: {} });

    expect(result.specs).toHaveLength(1);
    expect(result.specs[0]?.source).toBe('user');
    expect(result.files).toEqual([join(configDir, USER_HOOKS_FILE_NAME)]);
  });

  it('工作区未信任时项目级与 cursor 层被跳过，但**不**当作配置错误', () => {
    writeHooksFile(join(workspaceRoot, PROJECT_HOOKS_RELATIVE_PATH), oneHook('Stop', 'echo p'));
    writeHooksFile(join(workspaceRoot, CURSOR_HOOKS_RELATIVE_PATH), oneHook('Stop', 'echo c'));

    const result = discoverHooks({
      configDir,
      workspaceRoot,
      isTrusted: () => false,
      env: {},
    });

    expect(result.specs).toHaveLength(0);
    // 关键区分：这不是 warnings（配置没错），而是 untrustedFiles（还没授权）。
    expect(result.warnings).toHaveLength(0);
    expect(result.untrustedFiles).toEqual([
      join(workspaceRoot, PROJECT_HOOKS_RELATIVE_PATH),
      join(workspaceRoot, CURSOR_HOOKS_RELATIVE_PATH),
    ]);
  });

  it('工作区已信任时三层按 user → project → cursor 顺序合并', () => {
    writeHooksFile(join(configDir, USER_HOOKS_FILE_NAME), oneHook('Stop', 'echo user'));
    writeHooksFile(
      join(workspaceRoot, PROJECT_HOOKS_RELATIVE_PATH),
      oneHook('Stop', 'echo project'),
    );
    writeHooksFile(join(workspaceRoot, CURSOR_HOOKS_RELATIVE_PATH), oneHook('Stop', 'echo cursor'));

    const result = discoverHooks({ configDir, workspaceRoot, isTrusted: () => true, env: {} });

    expect(result.specs.map((spec) => spec.source)).toEqual(['user', 'project', 'cursor']);
    expect(result.specs.map((spec) => spec.command)).toEqual([
      'echo user',
      'echo project',
      'echo cursor',
    ]);
    expect(result.untrustedFiles).toHaveLength(0);
  });

  it('OPENAWORK_TRUST_PROJECT_HOOKS=1 时项目级无需逐工作区信任', () => {
    writeHooksFile(
      join(workspaceRoot, PROJECT_HOOKS_RELATIVE_PATH),
      oneHook('Stop', 'echo project'),
    );

    const result = discoverHooks({
      configDir,
      workspaceRoot,
      env: { OPENAWORK_TRUST_PROJECT_HOOKS: '1' },
    });

    expect(result.specs).toHaveLength(1);
    expect(result.specs[0]?.source).toBe('project');
  });

  it('文件不存在时静默跳过（hooks 缺失是常态）', () => {
    const result = discoverHooks({ configDir, workspaceRoot, isTrusted: () => true, env: {} });

    expect(result.specs).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(result.files).toHaveLength(0);
  });

  it('非法 JSON 产生告警但不影响其它层', () => {
    writeHooksFile(join(configDir, USER_HOOKS_FILE_NAME), '{ 这不是 JSON');
    writeHooksFile(join(workspaceRoot, PROJECT_HOOKS_RELATIVE_PATH), oneHook('Stop', 'echo ok'));

    const result = discoverHooks({ configDir, workspaceRoot, isTrusted: () => true, env: {} });

    expect(result.specs).toHaveLength(1);
    expect(result.specs[0]?.command).toBe('echo ok');
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('文件未变化时复用解析缓存（mtime + size 相同）', () => {
    const userHooksPath = join(configDir, USER_HOOKS_FILE_NAME);
    writeHooksFile(userHooksPath, oneHook('Stop', 'echo cached'));

    const first = discoverHooks({ configDir, workspaceRoot: null, env: {} });
    const second = discoverHooks({ configDir, workspaceRoot: null, env: {} });

    // 同一份 spec 对象引用即证明走了缓存（重新解析会产出新对象）。
    expect(second.specs[0]).toBe(first.specs[0]);
  });

  it('文件被删除后缓存条目一并失效', () => {
    const userHooksPath = join(configDir, USER_HOOKS_FILE_NAME);
    writeHooksFile(userHooksPath, oneHook('Stop', 'echo gone'));
    expect(discoverHooks({ configDir, workspaceRoot: null, env: {} }).specs).toHaveLength(1);

    rmSync(userHooksPath);
    expect(discoverHooks({ configDir, workspaceRoot: null, env: {} }).specs).toHaveLength(0);

    // 重新创建同名文件必须能再次被发现（缓存已被清掉，不是「记住了空」）。
    writeHooksFile(userHooksPath, oneHook('Stop', 'echo back'));
    expect(discoverHooks({ configDir, workspaceRoot: null, env: {} }).specs).toHaveLength(1);
  });
});

describe('按事件筛选', () => {
  function spec(overrides: Partial<HookSpec>): HookSpec {
    return {
      name: 'x',
      event: 'PreToolUse',
      command: 'true',
      enabled: true,
      timeoutMs: 5_000,
      source: 'user',
      sourcePath: '/tmp/hooks.json',
      ...overrides,
    };
  }

  it('事件不匹配的不选', () => {
    const specs = [spec({ event: 'Stop' }), spec({ event: 'PreToolUse' })];
    expect(selectHooksForEvent(specs, 'PreToolUse', 'bash')).toHaveLength(1);
  });

  it('enabled: false 的不选（保留在发现结果里是为了排障）', () => {
    const specs = [spec({ enabled: false })];
    expect(selectHooksForEvent(specs, 'PreToolUse', 'bash')).toHaveLength(0);
  });

  it('matcher 只对工具事件生效', () => {
    const specs = [spec({ matcher: 'bash' })];
    expect(selectHooksForEvent(specs, 'PreToolUse', 'bash')).toHaveLength(1);
    expect(selectHooksForEvent(specs, 'PreToolUse', 'write')).toHaveLength(0);
    // 非工具事件：matcher 被静默忽略（不是「永不匹配」）。
    expect(selectHooksForEvent([spec({ event: 'Stop', matcher: 'bash' })], 'Stop')).toHaveLength(1);
  });

  it('没有 matcher 的条目匹配任意工具', () => {
    const specs = [spec({ matcher: undefined })];
    expect(selectHooksForEvent(specs, 'PreToolUse', 'bash')).toHaveLength(1);
    expect(selectHooksForEvent(specs, 'PreToolUse', 'write')).toHaveLength(1);
  });
});
