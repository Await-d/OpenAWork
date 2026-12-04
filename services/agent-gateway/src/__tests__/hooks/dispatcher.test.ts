import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DISABLE_HOOKS_ENV, dispatchHookEvent, isHooksDisabled } from '../../hooks/dispatcher.js';
import { USER_HOOKS_FILE_NAME, resetHookDiscoveryCacheForTesting } from '../../hooks/discovery.js';

let workDir: string;
let configDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'openawork-hooks-dispatch-'));
  configDir = join(workDir, 'config');
  mkdirSync(configDir, { recursive: true });
  resetHookDiscoveryCacheForTesting();
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function installHooks(config: unknown): void {
  writeFileSync(join(configDir, USER_HOOKS_FILE_NAME), JSON.stringify(config));
}

/** 派发时统一带上的发现覆盖：隔离到临时 configDir，且只跑用户级。 */
function dispatch(input: Parameters<typeof dispatchHookEvent>[0]) {
  return dispatchHookEvent({
    ...input,
    discovery: { configDir, workspaceRoot: null, ...input.discovery },
    env: input.env ?? {},
  });
}

describe('hooks 派发：PreToolUse 的阻断语义', () => {
  it('exit 2 拒绝调用，并把 stderr 作为原因', async () => {
    installHooks({
      PreToolUse: [{ name: 'deny-guard', command: 'echo "不许动这个文件" >&2; exit 2' }],
    });

    const result = await dispatch({ event: 'PreToolUse', toolName: 'write' });

    expect(result.allowed).toBe(false);
    expect(result.denyReason).toBe('不许动这个文件');
    expect(result.denyHookName).toBe('deny-guard');
    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.exitCode).toBe(2);
  });

  it('exit 2 但 stderr 为空时退回 stdout，再退回兜底文案（denyReason 不能是空串）', async () => {
    installHooks({ PreToolUse: [{ name: 'quiet', command: 'exit 2' }] });

    const result = await dispatch({ event: 'PreToolUse', toolName: 'bash' });

    expect(result.allowed).toBe(false);
    expect(result.denyReason).toBeTruthy();
  });

  it('exit 0 放行', async () => {
    installHooks({ PreToolUse: [{ name: 'ok', command: 'exit 0' }] });

    const result = await dispatch({ event: 'PreToolUse', toolName: 'bash' });

    expect(result.allowed).toBe(true);
    expect(result.denyReason).toBeUndefined();
  });

  it('其它非零退出码**不**阻断（只有 exit 2 是拒绝语义）', async () => {
    installHooks({ PreToolUse: [{ name: 'broken', command: 'exit 1' }] });

    const result = await dispatch({ event: 'PreToolUse', toolName: 'bash' });

    expect(result.allowed).toBe(true);
    expect(result.records[0]?.failure).toContain('退出码 1');
  });

  it('第一条拒绝后不再执行后续 hook', async () => {
    const marker = join(workDir, 'second-ran');
    installHooks({
      PreToolUse: [
        { name: 'deny-first', command: 'exit 2' },
        { name: 'never', command: `touch "${marker}"` },
      ],
    });

    const result = await dispatch({ event: 'PreToolUse', toolName: 'bash' });

    expect(result.allowed).toBe(false);
    expect(result.records).toHaveLength(1);
    expect(() => rmSync(marker)).toThrow();
  });
});

describe('hooks 派发：非工具事件只记录不阻断', () => {
  it('PostToolUse 的 exit 2 不改变 allowed', async () => {
    installHooks({ PostToolUse: [{ name: 'lint', command: 'echo "lint failed" >&2; exit 2' }] });

    const result = await dispatch({ event: 'PostToolUse', toolName: 'write' });

    expect(result.allowed).toBe(true);
    expect(result.records[0]?.exitCode).toBe(2);
    expect(result.records[0]?.failure).toBeTruthy();
  });

  it('Stop 的 exit 2 不改变 allowed', async () => {
    installHooks({ Stop: [{ name: 'verify', command: 'exit 2' }] });

    const result = await dispatch({ event: 'Stop' });

    expect(result.allowed).toBe(true);
    expect(result.records).toHaveLength(1);
  });

  it('UserPromptSubmit 的 exit 2 不改变 allowed', async () => {
    installHooks({ UserPromptSubmit: [{ name: 'scan', command: 'exit 2' }] });

    const result = await dispatch({ event: 'UserPromptSubmit', prompt: '你好' });

    expect(result.allowed).toBe(true);
  });
});

describe('hooks 派发：失败一律 fail open', () => {
  it('超时按失败记录但不阻断', async () => {
    installHooks({ PreToolUse: [{ name: 'slow', command: 'sleep 10', timeout: 1 }] });

    const result = await dispatch({ event: 'PreToolUse', toolName: 'bash' });

    expect(result.allowed).toBe(true);
    expect(result.records[0]?.timedOut).toBe(true);
    expect(result.records[0]?.failure).toContain('超时');
  }, 20_000);

  it('命令不存在时记 spawn 失败但不阻断', async () => {
    installHooks({ PreToolUse: [{ name: 'ghost', command: '/definitely/not/a/binary-xyz' }] });

    const result = await dispatch({ event: 'PreToolUse', toolName: 'bash' });

    expect(result.allowed).toBe(true);
    expect(result.records[0]?.failure).toBeTruthy();
  });
});

describe('hooks 派发：总开关与空配置', () => {
  it('OPENAWORK_DISABLE_HOOKS=1 时整条链被摘掉（连配置都不读）', async () => {
    installHooks({ PreToolUse: [{ name: 'deny-all', command: 'exit 2' }] });

    const result = await dispatch({
      event: 'PreToolUse',
      toolName: 'bash',
      env: { [DISABLE_HOOKS_ENV]: '1' },
    });

    expect(result.allowed).toBe(true);
    expect(result.records).toHaveLength(0);
  });

  it('开关接受多种真值写法，且非法值视为关闭', () => {
    for (const value of ['1', 'true', 'TRUE', 'yes', 'on']) {
      expect(isHooksDisabled({ [DISABLE_HOOKS_ENV]: value }), value).toBe(true);
    }
    for (const value of ['0', 'false', '', 'no', 'maybe']) {
      expect(isHooksDisabled({ [DISABLE_HOOKS_ENV]: value }), value).toBe(false);
    }
    expect(isHooksDisabled({})).toBe(false);
  });

  it('没有任何 hook 配置时返回常量结果（零成本路径）', async () => {
    const first = await dispatch({ event: 'PreToolUse', toolName: 'bash' });
    const second = await dispatch({ event: 'PreToolUse', toolName: 'bash' });

    expect(first.allowed).toBe(true);
    expect(first.records).toHaveLength(0);
    // 同一份常量对象：调用方可以据此做引用比较优化（并证明没有新建对象）。
    expect(second).toBe(first);
  });
});

describe('hooks 派发：matcher 与载荷', () => {
  it('matcher 不匹配的 hook 不执行', async () => {
    const marker = join(workDir, 'ran');
    installHooks({
      PreToolUse: [{ name: 'only-bash', command: `touch "${marker}"`, matcher: 'bash' }],
    });

    const result = await dispatch({ event: 'PreToolUse', toolName: 'write' });

    expect(result.records).toHaveLength(0);
    expect(() => rmSync(marker)).toThrow();
  });

  it('hook 从 stdin 收到 JSON 载荷，并能读到环境变量', async () => {
    installHooks({
      PreToolUse: [
        {
          name: 'inspect',
          // 同时验证 stdin 与 OPENAWORK_HOOK_* 环境变量。
          command: `sh -c 'read -r payload; test -n "$payload" && test -n "$OPENAWORK_HOOK_EVENT"'`,
        },
      ],
    });

    const result = await dispatch({
      event: 'PreToolUse',
      toolName: 'bash',
      toolInput: { command: 'ls' },
    });

    expect(result.allowed).toBe(true);
    expect(result.records[0]?.failure).toBeNull();
  });
});
